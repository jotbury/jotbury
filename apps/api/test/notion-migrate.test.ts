// Jotbury — Notion-to-Jotbury migrator integration & unit tests (fake Notion server on localhost, fake data only).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { listBlocks } from '../src/blocks/service.ts';
import { getDatabase, getRow, listRows } from '../src/databases/service.ts';
import { createPage, getPage, listPages } from '../src/pages/service.ts';
import { exportNotionBundle } from '../src/migrate/export.ts';
import { detectDroppedContent } from '../src/migrate/import.ts';
import { parseMigrateArgs } from '../src/migrate/cli.ts';
import { translateNotionFormula } from '../src/migrate/formula-translate.ts';
import { NotionApiError, NotionClient } from '../src/migrate/notion-client.ts';
import type { NotionBlock, NotionDatabase, NotionPage } from '../src/migrate/types.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import { importNotionBundle, runCli } from './helpers/whole-bundle.ts';

type App = ReturnType<typeof buildApp>;

const FAKE_TOKEN = 'secret_fake_notion_token_never_leak_99999';
// Minimal valid 1x1 PNG (67 bytes)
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
let viewerId: string;

let server: http.Server;
let baseUrl: string;
let retryCounter = 0;

const DB_A_ID = '11111111-1111-4111-8111-111111111111';
const DB_B_ID = '22222222-2222-4222-8222-222222222222';
const PAGE_ROOT_ID = '33333333-3333-4333-8333-333333333333';
const PAGE_CHILD_ID = '44444444-4444-4444-8444-444444444444';
const ROW_A1_ID = '55555555-5555-4555-8555-555555555555';
const ROW_B1_ID = '66666666-6666-4666-8666-666666666666';
const SYNCED_SRC_ID = '77777777-7777-4777-8777-777777777777';

function makeFixtures(editedSuffix = '2026-12-01T10:00:00.000Z') {
  const dbA: NotionDatabase = {
    object: 'database',
    id: DB_A_ID,
    created_time: '2026-12-01T09:00:00.000Z',
    last_edited_time: editedSuffix,
    title: [{ type: 'text', plain_text: 'Fake Tasks' }],
    description: [{ type: 'text', plain_text: 'Fake task tracker' }],
    icon: { type: 'emoji', emoji: '📋' },
    parent: { type: 'page_id', page_id: PAGE_ROOT_ID },
    properties: {
      Title: { id: 'title', name: 'Title', type: 'title', title: {} },
      Notes: { id: 'p_notes', name: 'Notes', type: 'rich_text', rich_text: {} },
      Points: { id: 'p_pts', name: 'Points', type: 'number', number: { format: 'number' } },
      Priority: {
        id: 'p_prio',
        name: 'Priority',
        type: 'select',
        select: { options: [{ id: 'o1', name: 'High', color: 'red' }] },
      },
      Tags: {
        id: 'p_tags',
        name: 'Tags',
        type: 'multi_select',
        multi_select: { options: [{ id: 't1', name: 'Alpha', color: 'blue' }] },
      },
      State: {
        id: 'p_state',
        name: 'State',
        type: 'status',
        status: {
          options: [
            { id: 's1', name: 'Todo', color: 'gray' },
            { id: 's2', name: 'Doing', color: 'blue' },
            { id: 's3', name: 'Done', color: 'green' },
          ],
          groups: [
            { id: 'g1', name: 'To-do', option_ids: ['s1'] },
            { id: 'g2', name: 'In progress', option_ids: ['s2'] },
            { id: 'g3', name: 'Complete', option_ids: ['s3'] },
          ],
        },
      },
      Due: { id: 'p_due', name: 'Due', type: 'date', date: {} },
      Done: { id: 'p_done', name: 'Done', type: 'checkbox', checkbox: {} },
      Website: { id: 'p_url', name: 'Website', type: 'url', url: {} },
      Contact: { id: 'p_email', name: 'Contact', type: 'email', email: {} },
      Phone: { id: 'p_phone', name: 'Phone', type: 'phone_number', phone_number: {} },
      Owner: { id: 'p_owner', name: 'Owner', type: 'people', people: {} },
      ExternalPeople: { id: 'p_ext', name: 'ExternalPeople', type: 'people', people: {} },
      Seq: { id: 'p_seq', name: 'Seq', type: 'unique_id', unique_id: { prefix: 'TSK' } },
      CreatedAt: { id: 'p_ctime', name: 'CreatedAt', type: 'created_time', created_time: {} },
      UpdatedAt: { id: 'p_utime', name: 'UpdatedAt', type: 'last_edited_time', last_edited_time: {} },
      Author: { id: 'p_cby', name: 'Author', type: 'created_by', created_by: {} },
      Attachments: { id: 'p_files', name: 'Attachments', type: 'files', files: {} },
      ActionBtn: { id: 'p_btn', name: 'ActionBtn', type: 'button', button: {} },
      Project: {
        id: 'p_proj',
        name: 'Project',
        type: 'relation',
        relation: {
          database_id: DB_B_ID,
          type: 'dual_property',
          dual_property: { synced_property_id: 'p_tasks', synced_property_name: 'Tasks' },
        },
      },
      TaskCount: {
        id: 'p_rollup',
        name: 'TaskCount',
        type: 'rollup',
        rollup: { relation_property_id: 'p_proj', function: 'count' },
      },
      DoublePoints: {
        id: 'p_f1',
        name: 'DoublePoints',
        type: 'formula',
        formula: { expression: 'multiply(prop("Points"), 2)' },
      },
      ComplexFormula: {
        id: 'p_f2',
        name: 'ComplexFormula',
        type: 'formula',
        formula: { expression: 'style(prop("Notes"), "bold")' },
      },
    },
  };

  const dbB: NotionDatabase = {
    object: 'database',
    id: DB_B_ID,
    created_time: '2026-12-01T09:00:00.000Z',
    last_edited_time: editedSuffix,
    title: [{ type: 'text', plain_text: 'Fake Projects' }],
    parent: { type: 'workspace', workspace: true },
    properties: {
      Name: { id: 'title', name: 'Name', type: 'title', title: {} },
      Tasks: {
        id: 'p_tasks',
        name: 'Tasks',
        type: 'relation',
        relation: {
          database_id: DB_A_ID,
          type: 'dual_property',
          dual_property: { synced_property_id: 'p_proj', synced_property_name: 'Project' },
        },
      },
    },
  };

  const rowA1: NotionPage = {
    object: 'page',
    id: ROW_A1_ID,
    created_time: '2026-12-01T09:10:00.000Z',
    last_edited_time: editedSuffix,
    parent: { type: 'database_id', database_id: DB_A_ID },
    properties: {
      Title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Task One' }] },
      Notes: { id: 'p_notes', type: 'rich_text', has_more: true, rich_text: [] },
      Points: { id: 'p_pts', type: 'number', number: 5 },
      Priority: { id: 'p_prio', type: 'select', select: { name: 'High', color: 'red' } },
      Tags: { id: 'p_tags', type: 'multi_select', multi_select: [{ name: 'Alpha', color: 'blue' }] },
      State: { id: 'p_state', type: 'status', status: { name: 'Doing', color: 'blue' } },
      Due: { id: 'p_due', type: 'date', date: { start: '2026-12-20T14:30:00Z', end: '2026-12-21T16:00:00Z' } },
      Done: { id: 'p_done', type: 'checkbox', checkbox: true },
      Website: { id: 'p_url', type: 'url', url: 'https://example.com' },
      Contact: { id: 'p_email', type: 'email', email: 'fake@example.com' },
      Phone: { id: 'p_phone', type: 'phone_number', phone_number: '+1 555-0100' },
      Owner: {
        id: 'p_owner',
        type: 'people',
        people: [{ id: 'nu-1', name: 'Fake Owner', person: { email: ownerEmail } }],
      },
      ExternalPeople: {
        id: 'p_ext',
        type: 'people',
        people: [{ id: 'nu-2', name: 'Outside Person', person: { email: 'outside@example.com' } }],
      },
      Seq: { id: 'p_seq', type: 'unique_id', unique_id: { number: 42, prefix: 'TSK' } },
      CreatedAt: { id: 'p_ctime', type: 'created_time', created_time: '2026-12-01T09:10:00.000Z' },
      UpdatedAt: { id: 'p_utime', type: 'last_edited_time', last_edited_time: editedSuffix },
      Author: { id: 'p_cby', type: 'created_by', created_by: { id: 'nu-1' } },
      Attachments: {
        id: 'p_files',
        type: 'files',
        files: [{ type: 'file', name: 'spec.pdf', file: { url: `${baseUrl}/files/spec.pdf?sig=1` } }],
      },
      Project: { id: 'p_proj', type: 'relation', relation: [{ id: ROW_B1_ID }] },
      ComplexFormula: {
        id: 'p_f2',
        type: 'formula',
        formula: { type: 'string', string: 'computed-text' },
      },
    },
  };

  const rowB1: NotionPage = {
    object: 'page',
    id: ROW_B1_ID,
    created_time: '2026-12-01T09:05:00.000Z',
    last_edited_time: editedSuffix,
    parent: { type: 'database_id', database_id: DB_B_ID },
    properties: {
      Name: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Project Alpha' }] },
      Tasks: { id: 'p_tasks', type: 'relation', relation: [] },
    },
  };

  const rootPage: NotionPage = {
    object: 'page',
    id: PAGE_ROOT_ID,
    created_time: '2026-12-01T08:00:00.000Z',
    last_edited_time: editedSuffix,
    icon: { type: 'emoji', emoji: '🏠' },
    parent: { type: 'workspace', workspace: true },
    properties: {
      title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Fake Home' }] },
    },
  };

  const childPage: NotionPage = {
    object: 'page',
    id: PAGE_CHILD_ID,
    created_time: '2026-12-01T08:30:00.000Z',
    last_edited_time: editedSuffix,
    parent: { type: 'page_id', page_id: PAGE_ROOT_ID },
    properties: {
      title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Fake Child' }] },
    },
  };

  return { dbA, dbB, rowA1, rowB1, rootPage, childPage };
}

function makeRootBlocks(): NotionBlock[] {
  return [
    {
      object: 'block',
      id: 'b1',
      type: 'heading_1',
      heading_1: {
        is_toggleable: true,
        rich_text: [{ type: 'text', plain_text: 'Section 1', annotations: { bold: true, color: 'blue' } }],
      },
    },
    {
      object: 'block',
      id: 'b2',
      type: 'paragraph',
      paragraph: {
        rich_text: [
          { type: 'text', plain_text: 'Hello ', annotations: { italic: true, underline: true } },
          {
            type: 'text',
            plain_text: 'link',
            href: 'https://example.com',
            annotations: { strikethrough: true, code: true, color: 'yellow_background' },
          },
          { type: 'mention', plain_text: '@Owner', mention: { type: 'user', user: { id: 'nu-1', person: { email: ownerEmail } } } },
          { type: 'mention', plain_text: 'Fake Child', mention: { type: 'page', page: { id: PAGE_CHILD_ID } } },
          { type: 'mention', plain_text: '2026-12-25', mention: { type: 'date', date: { start: '2026-12-25' } } },
          { type: 'equation', plain_text: 'x^2', equation: { expression: 'x^2' } },
        ],
      },
    },
    {
      object: 'block',
      id: 'b3',
      type: 'bulleted_list_item',
      bulleted_list_item: { rich_text: [{ type: 'text', plain_text: 'Bullet A' }] },
    },
    {
      object: 'block',
      id: 'b4',
      type: 'numbered_list_item',
      numbered_list_item: { rich_text: [{ type: 'text', plain_text: 'Num 1' }] },
    },
    {
      object: 'block',
      id: 'b5',
      type: 'to_do',
      has_children: true,
      to_do: { checked: true, rich_text: [{ type: 'text', plain_text: 'Parent todo' }] },
      children: [
        {
          object: 'block',
          id: 'b5a',
          type: 'to_do',
          to_do: { checked: false, rich_text: [{ type: 'text', plain_text: 'Child todo' }] },
        },
      ],
    },
    {
      object: 'block',
      id: 'b6',
      type: 'toggle',
      has_children: true,
      toggle: { rich_text: [{ type: 'text', plain_text: 'Toggle me' }] },
      children: [
        { object: 'block', id: 'b6a', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'Inside toggle' }] } },
      ],
    },
    {
      object: 'block',
      id: 'b7',
      type: 'quote',
      quote: { rich_text: [{ type: 'text', plain_text: 'A quote' }] },
    },
    {
      object: 'block',
      id: 'b8',
      type: 'callout',
      has_children: true,
      callout: { icon: { type: 'emoji', emoji: '💡' }, color: 'gray_background', rich_text: [{ type: 'text', plain_text: 'Note' }] },
      children: [
        { object: 'block', id: 'b8a', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'After callout' }] } },
      ],
    },
    {
      object: 'block',
      id: 'b9',
      type: 'code',
      code: { language: 'typescript', rich_text: [{ type: 'text', plain_text: 'const x = 1;' }] },
    },
    {
      object: 'block',
      id: 'b10',
      type: 'equation',
      equation: { expression: 'E = mc^2' },
    },
    { object: 'block', id: 'b11', type: 'divider', divider: {} },
    { object: 'block', id: 'b12', type: 'table_of_contents', table_of_contents: {} },
    {
      object: 'block',
      id: 'b13',
      type: 'table',
      has_children: true,
      table: { has_column_header: true, has_row_header: false },
      children: [
        {
          object: 'block',
          id: 'b13a',
          type: 'table_row',
          table_row: { cells: [[{ type: 'text', plain_text: 'Col1' }], [{ type: 'text', plain_text: 'Col2' }]] },
        },
        {
          object: 'block',
          id: 'b13b',
          type: 'table_row',
          table_row: { cells: [[{ type: 'text', plain_text: 'V1' }], [{ type: 'text', plain_text: 'V2' }]] },
        },
      ],
    },
    {
      object: 'block',
      id: 'b14',
      type: 'column_list',
      has_children: true,
      column_list: {},
      children: [
        {
          object: 'block',
          id: 'b14a',
          type: 'column',
          has_children: true,
          column: {},
          children: [{ object: 'block', id: 'b14a1', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'L' }] } }],
        },
        {
          object: 'block',
          id: 'b14b',
          type: 'column',
          has_children: true,
          column: {},
          children: [{ object: 'block', id: 'b14b1', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'R' }] } }],
        },
      ],
    },
    {
      object: 'block',
      id: 'b15',
      type: 'image',
      image: { type: 'file', file: { url: `${baseUrl}/files/pixel.png?sig=1` }, caption: [{ type: 'text', plain_text: 'Pixel' }] },
    },
    {
      object: 'block',
      id: 'b16',
      type: 'bookmark',
      bookmark: { url: 'https://example.org', caption: [{ type: 'text', plain_text: 'Ex' }] },
    },
    {
      object: 'block',
      id: 'b17',
      type: 'embed',
      embed: { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    },
    {
      object: 'block',
      id: 'b18',
      type: 'link_preview',
      link_preview: { url: 'https://example.net' },
    },
    {
      object: 'block',
      id: 'b19',
      type: 'synced_block',
      synced_block: { synced_from: { block_id: SYNCED_SRC_ID } },
    },
    {
      object: 'block',
      id: 'b20',
      type: 'link_to_page',
      link_to_page: { type: 'page_id', page_id: PAGE_CHILD_ID },
    },
    {
      object: 'block',
      id: DB_A_ID,
      type: 'child_database',
      child_database: { title: 'Fake Tasks' },
    },
    {
      object: 'block',
      id: 'b21',
      type: 'breadcrumb',
      breadcrumb: {},
    },
  ];
}

function collectBlockChildren(blocks: NotionBlock[], out = new Map<string, NotionBlock[]>()): Map<string, NotionBlock[]> {
  for (const b of blocks) {
    if (Array.isArray(b.children)) {
      out.set(b.id, b.children);
      collectBlockChildren(b.children, out);
    }
  }
  return out;
}

let currentEditedTime = '2026-12-01T10:00:00.000Z';

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-migrate-test-'));
  savedImageDir = process.env.IMAGE_DIR;
  savedFileDir = process.env.FILE_DIR;
  process.env.IMAGE_DIR = path.join(tmpRoot, 'jotbury-images');
  process.env.FILE_DIR = path.join(tmpRoot, 'jotbury-files');

  app = buildApp();
  await app.ready();

  const uniq = Date.now().toString(36);
  ownerEmail = `mig-owner-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: ownerEmail, password: 'password123', name: 'Mig Owner' },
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

  const vEmail = `mig-viewer-${uniq}@example.com`;
  const vReg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: vEmail, password: 'password123', name: 'Mig Viewer' },
  });
  viewerId = (JSON.parse(vReg.body) as { user: { id: string } }).user.id;
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: { authorization: `Bearer ${regBody.accessToken}` },
    payload: { workspaceId, email: vEmail, role: 'viewer' },
  });
  const invTok = await mailedInviteToken(inv);
  await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: { authorization: `Bearer ${(JSON.parse(vReg.body) as { accessToken: string }).accessToken}` },
    payload: { token: invTok },
  });

  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/files/pixel.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(TINY_PNG);
      return;
    }
    if (url.pathname === '/files/spec.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(TINY_PDF);
      return;
    }

    assert.equal(req.headers.authorization, `Bearer ${FAKE_TOKEN}`);
    assert.equal(req.headers['notion-version'], '2022-06-28');

    if (url.pathname === '/v1/pages/retry-test') {
      retryCounter++;
      if (retryCounter === 1) {
        res.writeHead(429, { 'Retry-After': '0' });
        res.end('{}');
        return;
      }
      if (retryCounter === 2) {
        res.writeHead(503);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const fx = makeFixtures(currentEditedTime);

    if (req.method === 'POST' && url.pathname === '/v1/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [fx.dbA, fx.dbB, fx.rootPage, fx.childPage],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/databases/${DB_A_ID}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(fx.dbA));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/databases/${DB_B_ID}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(fx.dbB));
      return;
    }
    if (req.method === 'POST' && url.pathname === `/v1/databases/${DB_A_ID}/query`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [fx.rowA1], has_more: false, next_cursor: null }));
      return;
    }
    if (req.method === 'POST' && url.pathname === `/v1/databases/${DB_B_ID}/query`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [fx.rowB1], has_more: false, next_cursor: null }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/pages/${ROW_A1_ID}/properties/p_notes`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          results: [{ object: 'property_item', type: 'rich_text', rich_text: { type: 'text', plain_text: 'Paginated note' } }],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/blocks/${PAGE_ROOT_ID}/children`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: makeRootBlocks(), has_more: false, next_cursor: null }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/blocks/${SYNCED_SRC_ID}/children`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [{ object: 'block', id: 's1', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'Synced!' }] } }],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/blocks/') && url.pathname.endsWith('/children')) {
      const blockId = url.pathname.slice('/v1/blocks/'.length, -'/children'.length);
      const childrenMap = collectBlockChildren(makeRootBlocks());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: childrenMap.get(blockId) ?? [], has_more: false, next_cursor: null }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'object_not_found', message: 'not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  if (savedImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = savedImageDir;
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('NotionClient handles 429 Retry-After, 5xx retries, and redacts token on errors', async () => {
  retryCounter = 0;
  const client = new NotionClient({
    token: FAKE_TOKEN,
    baseUrl,
    minIntervalMs: 0,
    retryBaseDelayMs: 1,
  });
  const res = await client.getPage('retry-test');
  assert.equal((res as unknown as { ok: boolean }).ok, true);
  assert.equal(retryCounter, 3);

  await assert.rejects(
    () => client.getDatabase('missing-id'),
    (err: unknown) => err instanceof NotionApiError && err.status === 404 && !err.message.includes(FAKE_TOKEN),
  );
});

test('formula translator translates supported Notion syntax and rejects unsupported', () => {
  const ok = translateNotionFormula('multiply(prop("Points"), 2)', [
    {
      id: 'p1',
      databaseId: 'd1',
      workspaceId: 'w1',
      name: 'Points',
      type: 'number',
      config: {},
      position: 'V',
      createdAt: new Date(),
    },
  ]);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.expression, '(prop("Points") * 2)');

  const bad = translateNotionFormula('style(prop("Points"), "bold")', []);
  assert.equal(bad.ok, false);
});

test('CLI arg parser validates export and import flags', () => {
  assert.equal(parseMigrateArgs([]).ok, false);
  assert.equal(parseMigrateArgs(['export']).ok, false);
  assert.equal(parseMigrateArgs(['export', '--out', '/tmp/b', '--only', 'id1', '--limit-rows=5']).ok, true);
  assert.equal(parseMigrateArgs(['import', '--bundle', '/tmp/b', '--workspace', 'w1', '--as-user', 'u1', '--dry-run']).ok, true);
});

test('full export -> dry-run -> import -> idempotent rerun -> broken object isolation', async () => {
  const bundleDir = path.join(tmpRoot, 'bundle');

  // 1. Export
  const expRes = await exportNotionBundle({
    outDir: bundleDir,
    token: FAKE_TOKEN,
    apiUrl: baseUrl,
    minIntervalMs: 0,
    retryBaseDelayMs: 1,
  });
  assert.equal(expRes.databasesExported, 2);
  assert.equal(expRes.pagesExported, 2);
  assert.equal(expRes.rowsExported, 2);
  assert.equal(expRes.filesDownloaded, 2);
  assert.equal(expRes.failedIds.length, 0);

  // Permissions check (0700 dir, 0600 manifest).
  const dirMode = fs.statSync(bundleDir).mode & 0o777;
  assert.equal(dirMode, 0o700);
  const fileMode = fs.statSync(path.join(bundleDir, 'manifest.json')).mode & 0o777;
  assert.equal(fileMode, 0o600);

  // Resumable export skips unchanged objects.
  const expRes2 = await exportNotionBundle({
    outDir: bundleDir,
    token: FAKE_TOKEN,
    apiUrl: baseUrl,
    minIntervalMs: 0,
    retryBaseDelayMs: 1,
  });
  assert.equal(expRes2.pagesSkipped, 2);
  assert.equal(expRes2.rowsSkipped, 2);

  // 2. Non-admin --as-user is rejected.
  await assert.rejects(() =>
    importNotionBundle({ bundleDir, workspaceId, asUserId: viewerId }),
  );

  // 3. Dry-run writes nothing to DB or idmap.
  const dryReport = await importNotionBundle({
    bundleDir,
    workspaceId,
    asUserId: ownerId,
    dryRun: true,
  });
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.pages.created, 2);
  assert.equal(dryReport.rows.created, 2);
  assert.equal(fs.existsSync(path.join(bundleDir, 'idmap.json')), false);

  // 4. Real import via CLI (verifies stdout has counts only & no token).
  const logs: string[] = [];
  const errs: string[] = [];
  const code = await runCli(
    ['import', '--bundle', bundleDir, '--workspace', workspaceId, '--as-user', ownerId],
    { NOTION_TOKEN: FAKE_TOKEN },
    { log: (s) => logs.push(s), error: (s) => errs.push(s) },
  );
  // One block of a kind that Jotbury does not have: everything else is there, and it says that this is not.
  assert.equal(code, 3, errs.join('\n'));
  assert.match(errs.join('\n'), /^not complete: import .*unsupported_block=1/);
  const said = [...logs, ...errs].join('\n');
  for (const secret of [FAKE_TOKEN, 'Fake Home', ownerEmail]) assert.ok(!said.includes(secret));
  assert.ok(fs.existsSync(path.join(bundleDir, 'idmap.json')));
  assert.ok(fs.existsSync(path.join(bundleDir, 'report.json')));

  // Verify pages & tree in Jotbury.
  const pages = await listPages(ownerId, workspaceId, undefined, undefined, true);
  const rootJotbury = pages.find((p) => p.title === 'Fake Home');
  const childJotbury = pages.find((p) => p.title === 'Fake Child');
  assert.ok(rootJotbury);
  assert.ok(childJotbury);
  assert.equal(childJotbury.parentId, rootJotbury.id);

  // Verify root page doc blocks (unsupported block callout + synced + image + nested todo).
  const rootBlocks = await listBlocks(ownerId, rootJotbury.id);
  const docBlock = rootBlocks.find((b) => b.type === 'doc');
  assert.ok(docBlock?.content);
  assert.ok(docBlock.content.includes('Unsupported Notion block: breadcrumb'));
  assert.ok(docBlock.content.includes('Synced!'));
  assert.ok(docBlock.content.includes('After callout'));
  assert.ok(docBlock.content.includes('Child todo'));
  const parsedDoc = JSON.parse(docBlock.content) as { content: Array<{ type: string; content?: Array<{ type: string; attrs?: Record<string, unknown>; content?: Array<{ text?: string }> }> }> };
  const taskList = parsedDoc.content.find((n) => n.type === 'taskList');
  assert.ok(taskList?.content);
  assert.deepStrictEqual(taskList.content[0].attrs, { checked: true });
  assert.equal(taskList.content[0].content?.[0].text, 'Parent todo');
  assert.deepStrictEqual(taskList.content[1].attrs, { checked: false, indent: 1 });
  assert.equal(taskList.content[1].content?.[0].text, 'Child todo');
  assert.ok(docBlock.content.includes('Inside toggle'));
  assert.ok(docBlock.content.includes('Col1'));
  assert.ok(docBlock.content.includes('L'));

  // Verify databases, two-way relation, formula, rollup, and row values.
  const idMap = JSON.parse(fs.readFileSync(path.join(bundleDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string }>;
  };
  const jotburyDbA = await getDatabase(ownerId, idMap.entries[DB_A_ID].jotburyId);
  const jotburyDbB = await getDatabase(ownerId, idMap.entries[DB_B_ID].jotburyId);
  assert.ok(jotburyDbA.properties.some((p) => p.name === 'Created (Notion)' && p.type === 'date'));
  assert.ok(jotburyDbA.properties.some((p) => p.name === 'DoublePoints' && p.type === 'formula'));
  assert.ok(jotburyDbA.properties.some((p) => p.name === 'ComplexFormula' && p.type === 'text'));
  assert.ok(jotburyDbA.properties.some((p) => p.name === 'ExternalPeople' && p.type === 'text'));
  assert.ok(jotburyDbB.properties.some((p) => p.type === 'relation'));

  const rowsA = await listRows(ownerId, jotburyDbA.id);
  assert.equal(rowsA.items.length, 1);
  const rowA = rowsA.items[0];
  assert.equal(rowA.title, 'Task One');
  const attachments = jotburyDbA.properties.find((p) => p.name === 'Attachments');
  assert.equal(attachments?.type, 'files');
  const files = (await getRow(ownerId, rowA.id)).values[attachments!.id] as Array<{ fileId: string; name: string }>;
  assert.deepEqual(files.map((f) => f.name), ['spec.pdf']); // the file stands in its cell, not on the row's page

  // 5. Idempotent rerun creates nothing new.
  const rerunReport = await importNotionBundle({ bundleDir, workspaceId, asUserId: ownerId });
  assert.equal(rerunReport.pages.created, 0);
  assert.deepEqual([rerunReport.pages.skipped, rerunReport.pages.updated], [1, 1]); // the page with the unknown block is not done
  assert.equal(rerunReport.rows.created, 0);
  assert.equal(rerunReport.rows.skipped, 2);

  // 6. One broken object is reported in failures and others still import (exit 1).
  const brokenId = '99999999-9999-4999-8999-999999999999';
  const dbBFile = path.join(bundleDir, 'databases', `${DB_B_ID}.json`);
  const dbBJson = JSON.parse(fs.readFileSync(dbBFile, 'utf8')) as { rowIds: string[] };
  dbBJson.rowIds.push(brokenId);
  fs.writeFileSync(dbBFile, JSON.stringify(dbBJson, null, 2));

  const failCode = await runCli(
    ['import', '--bundle', bundleDir, '--workspace', workspaceId, '--as-user', ownerId],
    {},
    { log: () => {}, error: () => {} },
  );
  assert.equal(failCode, 1);
  const failReport = JSON.parse(fs.readFileSync(path.join(bundleDir, 'report.json'), 'utf8')) as {
    failures: Array<{ id: string }>;
  };
  assert.ok(failReport.failures.some((f) => f.id === brokenId));
});

test('data-loss guard flags content-dropped when sanitiser drops text or nodes', async () => {
  assert.equal(
    detectDroppedContent(
      JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'abc' }] }] }),
      JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ab' }] }] }),
    ),
    true,
  );
  assert.equal(
    detectDroppedContent(
      JSON.stringify({
        type: 'doc',
        content: [{ type: 'bookmark', attrs: { url: 'mailto:a@example.com' } }],
      }),
      JSON.stringify({ type: 'doc', content: [] }),
    ),
    true,
  );
  assert.equal(
    detectDroppedContent(
      JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }] }),
      JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }] }),
    ),
    false,
  );

  const dropBundle = path.join(tmpRoot, 'drop-bundle');
  fs.mkdirSync(path.join(dropBundle, 'pages'), { recursive: true });
  const dropPageId = '88888888-8888-4888-8888-888888888888';
  fs.writeFileSync(
    path.join(dropBundle, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [],
      pageIds: [dropPageId],
      rowIds: [],
      lastEdited: { [dropPageId]: '2026-12-01T00:00:00.000Z' },
      files: {},
    }),
  );
  fs.writeFileSync(
    path.join(dropBundle, 'pages', `${dropPageId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: dropPageId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        parent: { type: 'workspace', workspace: true },
        properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Drop Guard Page' }] } },
      },
      blocks: [
        {
          object: 'block',
          id: 'd1',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', plain_text: 'Kept text' }] },
        },
        {
          object: 'block',
          id: 'd2',
          type: 'bookmark',
          bookmark: { url: 'mailto:dropped@example.com' },
        },
      ],
    }),
  );

  const code = await runCli(
    ['import', '--bundle', dropBundle, '--workspace', workspaceId, '--as-user', ownerId],
    {},
    { log: () => {}, error: () => {} },
  );
  assert.equal(code, 1);

  const dropReport = JSON.parse(fs.readFileSync(path.join(dropBundle, 'report.json'), 'utf8')) as {
    warningsByKind: Record<string, number>;
    failures: Array<{ id: string; kind: string; code: string }>;
  };
  assert.ok((dropReport.warningsByKind['content-dropped'] ?? 0) >= 1);
  assert.ok(
    dropReport.failures.some(
      (f) => f.id === dropPageId && f.kind === 'blocks' && f.code === 'content-dropped',
    ),
  );
});

test('import validates idmap workspaceId and provenance before writing', async () => {
  const otherReg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `other-ws-${Date.now()}@example.com`,
      password: 'password123',
      name: 'Other Owner',
    },
  });
  assert.equal(otherReg.statusCode, 200);
  const otherJwt = (JSON.parse(otherReg.body) as { accessToken: string }).accessToken;
  const otherWsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${otherJwt}` },
  });
  const otherWsId = (JSON.parse(otherWsRes.body) as Array<{ id: string }>)[0].id;
  const otherUserId = (JSON.parse(otherReg.body) as { user: { id: string } }).user.id;
  const victimPage = await createPage(otherUserId, otherWsId, { title: 'Untouched Victim' });
  const sameWsForeignPage = await createPage(ownerId, workspaceId, { title: 'Same WS Unowned' });

  const bDir = path.join(tmpRoot, 'idmap-sec-bundle');
  fs.mkdirSync(path.join(bDir, 'pages'), { recursive: true });
  const p1 = crypto.randomUUID();
  const p2 = crypto.randomUUID();

  fs.writeFileSync(
    path.join(bDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [],
      pageIds: [p1, p2],
      rowIds: [],
      lastEdited: {},
      files: {},
    }),
  );
  for (const [pid, title] of [
    [p1, 'Overwrite Victim'],
    [p2, 'Overwrite Same WS'],
  ] as const) {
    fs.writeFileSync(
      path.join(bDir, 'pages', `${pid}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: pid,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-02T00:00:00.000Z',
          parent: { type: 'workspace', workspace: true },
          properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: title }] } },
        },
        blocks: [],
      }),
    );
  }

  // 1. Refuse to run when idmap.json names another workspace.
  fs.writeFileSync(
    path.join(bDir, 'idmap.json'),
    JSON.stringify({
      version: 1,
      workspaceId: otherWsId,
      importId: crypto.randomUUID(),
      entries: {},
    }),
  );
  await assert.rejects(
    () => importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId }),
    /workspace/i,
  );

  // 2. Tampered entries (foreign workspace page & wrong provenance) fail without writing.
  fs.writeFileSync(
    path.join(bDir, 'idmap.json'),
    JSON.stringify({
      version: 1,
      workspaceId,
      importId: crypto.randomUUID(),
      entries: {
        [p1]: {
          jotburyId: victimPage.id,
          kind: 'page',
          notionId: p1,
          createdAt: victimPage.createdAt.toISOString(),
        },
        [p2]: {
          jotburyId: sameWsForeignPage.id,
          kind: 'page',
          notionId: p2,
          createdAt: '1999-01-01T00:00:00.000Z',
        },
      },
    }),
  );
  const report = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.ok(report.failures.some((f) => f.id === p1 && f.kind === 'page'));
  assert.ok(report.failures.some((f) => f.id === p2 && f.kind === 'page'));

  const victimAfter = await getPage(otherUserId, victimPage.id);
  assert.equal(victimAfter.title, 'Untouched Victim');
  const sameWsAfter = await getPage(ownerId, sameWsForeignPage.id);
  assert.equal(sameWsAfter.title, 'Same WS Unowned');
});

test('import only advances lastEditedTime after body and files succeed, and does not duplicate on retry', async () => {
  const bDir = path.join(tmpRoot, 'retry-body-bundle');
  fs.mkdirSync(path.join(bDir, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'files'), { recursive: true });

  const pageId = crypto.randomUUID();
  const imgFile = `${crypto.randomUUID()}.png`;
  const missingFile = `${crypto.randomUUID()}.png`;
  fs.writeFileSync(path.join(bDir, 'files', imgFile), TINY_PNG);
  fs.writeFileSync(path.join(bDir, 'files', missingFile), 'no picture');

  const imgUrl = 'https://example.com/a.png';
  const missingUrl = 'https://example.com/missing.png';

  fs.writeFileSync(
    path.join(bDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [],
      pageIds: [pageId],
      rowIds: [],
      lastEdited: {},
      files: {
        [imgUrl]: { localName: imgFile, originalName: 'a.png', mime: 'image/png', sizeBytes: TINY_PNG.length },
        [missingUrl]: { localName: missingFile, originalName: 'b.png', mime: 'image/png', sizeBytes: TINY_PNG.length },
      },
    }),
  );
  fs.writeFileSync(
    path.join(bDir, 'pages', `${pageId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: pageId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T12:00:00.000Z',
        parent: { type: 'workspace', workspace: true },
        properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Retry Body Page' }] } },
      },
      blocks: [
        { object: 'block', id: 'b1', type: 'image', image: { type: 'file', file: { url: imgUrl } } },
        { object: 'block', id: 'b2', type: 'image', image: { type: 'file', file: { url: missingUrl } } },
      ],
    }),
  );

  // First run: the second picture is none, a file failure -> lastEditedTime must NOT be checkpointed.
  const r1 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(r1.files.failed, 1);
  const idMapAfter1 = JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string; lastEditedTime?: string }>;
    uploadedFiles?: Record<string, string>;
  };
  const createdJotburyId = idMapAfter1.entries[pageId].jotburyId;
  assert.ok(createdJotburyId);
  assert.equal(idMapAfter1.entries[pageId].lastEditedTime, undefined);
  const cachedImgId = idMapAfter1.uploadedFiles?.[`${createdJotburyId}:image:${imgFile}`];
  assert.ok(cachedImgId);

  // Fix that file and rerun: should redo body, reuse cached image without duplicating, and checkpoint lastEditedTime.
  fs.writeFileSync(path.join(bDir, 'files', missingFile), TINY_PNG);
  const r2 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(r2.files.failed, 0);
  assert.equal(r2.pages.created, 0);
  assert.equal(r2.pages.updated, 1);
  const idMapAfter2 = JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string; lastEditedTime?: string }>;
    uploadedFiles?: Record<string, string>;
  };
  assert.equal(idMapAfter2.entries[pageId].jotburyId, createdJotburyId);
  assert.equal(idMapAfter2.entries[pageId].lastEditedTime, '2026-12-01T12:00:00.000Z');
  assert.equal(idMapAfter2.uploadedFiles?.[`${createdJotburyId}:image:${imgFile}`], cachedImgId);
});

test('import rejects unsafe bundle paths, non-uuid filenames, and symlinks', async () => {
  const bDir = path.join(tmpRoot, 'unsafe-paths-bundle');
  fs.mkdirSync(path.join(bDir, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'files'), { recursive: true });

  const outsideSecret = path.join(tmpRoot, 'outside-secret.png');
  fs.writeFileSync(outsideSecret, TINY_PNG);

  const symFile = `${crypto.randomUUID()}.png`;
  fs.symlinkSync(outsideSecret, path.join(bDir, 'files', symFile));

  const pageId = crypto.randomUUID();
  const symPageId = crypto.randomUUID();
  const outsidePage = path.join(tmpRoot, 'outside-page.json');
  fs.writeFileSync(outsidePage, '{}');
  fs.symlinkSync(outsidePage, path.join(bDir, 'pages', `${symPageId}.json`));

  const badNameUrl = 'https://example.com/badname.png';
  const traversalUrl = 'https://example.com/trav.png';
  const symUrl = 'https://example.com/sym.png';

  fs.writeFileSync(
    path.join(bDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [],
      pageIds: [pageId, symPageId],
      rowIds: [],
      lastEdited: {},
      files: {
        [badNameUrl]: { localName: 'not-a-uuid.png', originalName: 'bad.png', mime: 'image/png', sizeBytes: 10 },
        [traversalUrl]: { localName: '../outside-secret.png', originalName: 'trav.png', mime: 'image/png', sizeBytes: 10 },
        [symUrl]: { localName: symFile, originalName: 'sym.png', mime: 'image/png', sizeBytes: 10 },
      },
    }),
  );
  fs.writeFileSync(
    path.join(bDir, 'pages', `${pageId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: pageId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        parent: { type: 'workspace', workspace: true },
        properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Path Checks' }] } },
      },
      blocks: [
        { object: 'block', id: 'b1', type: 'image', image: { type: 'file', file: { url: badNameUrl } } },
        { object: 'block', id: 'b2', type: 'image', image: { type: 'file', file: { url: traversalUrl } } },
        { object: 'block', id: 'b3', type: 'image', image: { type: 'file', file: { url: symUrl } } },
      ],
    }),
  );

  // Links that lead out of the folder: nothing is imported at all.
  await assert.rejects(importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId }), (err: { code: string; lines: string[] }) => {
    assert.equal(err.code, 'export_not_whole');
    assert.deepEqual(err.lines.slice(0, 2), [`page, unreadable: 1 (${symPageId})`, `picture, unreadable: 1 (${symFile})`]);
    return true;
  });
  fs.rmSync(path.join(bDir, 'files', symFile));
  fs.rmSync(path.join(bDir, 'pages', `${symPageId}.json`));
  const manifest = JSON.parse(fs.readFileSync(path.join(bDir, 'manifest.json'), 'utf8')) as { pageIds: string[]; files: Record<string, unknown> };
  manifest.pageIds = [pageId];
  delete manifest.files[symUrl];
  fs.writeFileSync(path.join(bDir, 'manifest.json'), JSON.stringify(manifest));

  const report = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(report.files.failed, 2);
  assert.ok(report.failures.some((f) => f.id === 'not-a-uuid.png' && f.kind === 'file'));
  assert.ok(report.failures.some((f) => f.id === '../outside-secret.png' && f.kind === 'file'));
});

test('import reconciles select/status/multi_select options on rerun and makes the options that only a row has', async () => {
  const bDir = path.join(tmpRoot, 'options-reconcile-bundle');
  fs.mkdirSync(path.join(bDir, 'databases'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'rows'), { recursive: true });

  const dbId = crypto.randomUUID();
  const rowId = crypto.randomUUID();

  const writeBundle = (opts: {
    selectOpts: Array<{ id: string; name: string; color: string }>;
    multiOpts: Array<{ id: string; name: string; color: string }>;
    statusOpts: Array<{ id: string; name: string; color: string }>;
    rowSelect: string;
    rowMulti: string[];
    rowStatus: string;
    edited: string;
  }) => {
    fs.writeFileSync(
      path.join(bDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        exportedAt: '2026-12-01T00:00:00.000Z',
        databaseIds: [dbId],
        pageIds: [],
        rowIds: [rowId],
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
          last_edited_time: opts.edited,
          title: [{ type: 'text', plain_text: 'Opt DB' }],
          parent: { type: 'workspace', workspace: true },
          properties: {
            Name: { id: 'title', name: 'Name', type: 'title', title: {} },
            Prio: { id: 'p_sel', name: 'Prio', type: 'select', select: { options: opts.selectOpts } },
            Tags: { id: 'p_mul', name: 'Tags', type: 'multi_select', multi_select: { options: opts.multiOpts } },
            State: {
              id: 'p_sta',
              name: 'State',
              type: 'status',
              status: {
                options: opts.statusOpts,
                groups: [{ id: 'g1', name: 'To-do', option_ids: opts.statusOpts.map((o) => o.id) }],
              },
            },
          },
        },
        rowIds: [rowId],
      }),
    );
    fs.writeFileSync(
      path.join(bDir, 'rows', `${rowId}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: rowId,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: opts.edited,
          parent: { type: 'database_id', database_id: dbId },
          properties: {
            Name: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Opt Row' }] },
            Prio: { id: 'p_sel', type: 'select', select: { name: opts.rowSelect } },
            Tags: { id: 'p_mul', type: 'multi_select', multi_select: opts.rowMulti.map((name) => ({ name })) },
            State: { id: 'p_sta', type: 'status', status: { name: opts.rowStatus } },
          },
        },
        blocks: [],
      }),
    );
  };

  // Run 1: initial options
  writeBundle({
    selectOpts: [{ id: 's1', name: 'High', color: 'red' }],
    multiOpts: [{ id: 'm1', name: 'Alpha', color: 'blue' }],
    statusOpts: [{ id: 'st1', name: 'Todo', color: 'gray' }],
    rowSelect: 'High',
    rowMulti: ['Alpha'],
    rowStatus: 'Todo',
    edited: '2026-12-01T01:00:00.000Z',
  });
  const r1 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(r1.failures.length, 0);

  const idMap1 = JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string }>;
  };
  const dbBefore = await getDatabase(ownerId, idMap1.entries[dbId].jotburyId);
  const prioBefore = dbBefore.properties.find((p) => p.name === 'Prio')!;
  const origHighId = ((prioBefore.config as { options: Array<{ id: string; name: string }> }).options)[0].id;

  // Run 2: rename 'High' -> 'Critical' (same Notion id 's1'), add 'Medium', add 'Beta', add 'Blocked'
  writeBundle({
    selectOpts: [
      { id: 's1', name: 'Critical', color: 'red' },
      { id: 's2', name: 'Medium', color: 'yellow' },
    ],
    multiOpts: [
      { id: 'm1', name: 'Alpha', color: 'blue' },
      { id: 'm2', name: 'Beta', color: 'green' },
    ],
    statusOpts: [
      { id: 'st1', name: 'Todo', color: 'gray' },
      { id: 'st2', name: 'Blocked', color: 'red' },
    ],
    rowSelect: 'Critical',
    rowMulti: ['Alpha', 'Beta'],
    rowStatus: 'Blocked',
    edited: '2026-12-01T02:00:00.000Z',
  });
  const r2 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(r2.failures.length, 0);

  const dbAfter = await getDatabase(ownerId, idMap1.entries[dbId].jotburyId);
  const prioAfter = dbAfter.properties.find((p) => p.name === 'Prio')!;
  const prioOptsAfter = (prioAfter.config as { options: Array<{ id: string; name: string }> }).options;
  const criticalOpt = prioOptsAfter.find((o) => o.name === 'Critical');
  assert.ok(criticalOpt);
  assert.equal(criticalOpt.id, origHighId); // Preserved existing Jotbury option id
  assert.ok(prioOptsAfter.some((o) => o.name === 'Medium'));

  const rowsAfter = await listRows(ownerId, dbAfter.id);
  assert.equal(rowsAfter.items[0].values[prioAfter.id], origHighId);

  // Run 3: an option of the row that the table does not have is made in Jotbury, and named: no row is left out, nothing is empty in silence
  writeBundle({
    selectOpts: [{ id: 's1', name: 'Critical', color: 'red' }],
    multiOpts: [{ id: 'm1', name: 'Alpha', color: 'blue' }],
    statusOpts: [{ id: 'st1', name: 'Todo', color: 'gray' }],
    rowSelect: 'GhostOption',
    rowMulti: ['Alpha'],
    rowStatus: 'Todo',
    edited: '2026-12-01T03:00:00.000Z',
  });
  const r3 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.deepEqual([r3.failures, r3.warningsByKind.option_not_in_table], [[], 1]);
  const made = ((await getDatabase(ownerId, dbAfter.id)).properties.find((p) => p.id === prioAfter.id)!.config as { options: Array<{ id: string; name: string }> }).options;
  assert.equal((await listRows(ownerId, dbAfter.id)).items[0].values[prioAfter.id], made.find((o) => o.name === 'GhostOption')!.id);
});
