// Jotbury — Stream S3: the "Getting started" onboarding page created exactly once for each
// brand-new workspace by bootstrap_user_workspace. Integration tests against the real DB.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { ensureRls } from './helpers/rls.ts';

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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

interface PageRow {
  id: string;
  title: string;
  icon: string | null;
  position: string;
}

interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
}

const ALLOWED_NODE_TYPES = new Set([
  'doc', 'heading', 'paragraph', 'bulletList', 'listItem', 'text',
]);

function assertOnlyAllowedTypes(node: DocNode): void {
  assert.ok(
    ALLOWED_NODE_TYPES.has(node.type),
    `unexpected node type ${node.type} in onboarding doc`,
  );
  for (const child of node.content ?? []) assertOnlyAllowedTypes(child);
}

let app: App;
let superC: pg.Client;
let userId: string;
let token: string;
let workspaceId: string;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);

  app = buildApp();
  await app.ready();

  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s3onboard-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: 'S3 Onboard' },
  });
  assert.equal(reg.statusCode, 200, `register: ${reg.body}`);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    user: { id: string };
  };
  userId = body.user.id;
  token = body.accessToken;
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(token) });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  workspaceId = (JSON.parse(wsRes.body) as { id: string }[])[0].id;
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('a newly registered user gets exactly one Getting started page', async () => {
  const res = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${workspaceId}`,
    headers: auth(token),
  });
  assert.equal(res.statusCode, 200, res.body);
  const pages = JSON.parse(res.body) as PageRow[];
  assert.equal(pages.length, 1, `expected exactly 1 page, got ${pages.length}: ${res.body}`);
  assert.equal(pages[0].title, 'Getting started');

  const { rows } = await superC.query(
    `SELECT count(*)::int AS n FROM pages WHERE workspace_id = $1 AND title = 'Getting started'`,
    [workspaceId],
  );
  assert.equal(rows[0].n, 1, 'exactly one Getting started page in the DB');
});

test('the Getting started page holds one real doc block with valid, allowed content', async () => {
  const res = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${workspaceId}`,
    headers: auth(token),
  });
  const pageId = (JSON.parse(res.body) as PageRow[])[0].id;

  const blocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}/blocks`,
    headers: auth(token),
  });
  assert.equal(blocksRes.statusCode, 200, blocksRes.body);
  const blocks = JSON.parse(blocksRes.body) as { id: string; type: string; content: string | null }[];
  const docBlocks = blocks.filter((b) => b.type === 'doc');
  assert.equal(docBlocks.length, 1, `expected one doc block, got ${docBlocks.length}`);

  const doc = JSON.parse(docBlocks[0].content ?? 'null') as DocNode;
  assert.ok(doc, 'doc block has content');
  assert.equal(doc.type, 'doc');
  assert.ok(Array.isArray(doc.content) && doc.content.length >= 4, 'doc has several sections');
  assertOnlyAllowedTypes(doc);

  // Real text, not placeholders.
  const text = JSON.stringify(doc);
  assert.ok(text.includes('Welcome to Jotbury'));
  assert.ok(!/lorem|TODO|FIXME|coming soon|placeholder/i.test(text), 'no placeholder copy');
});

test('re-running the bootstrap for the same user does not duplicate the onboarding page', async () => {
  // The bootstrap is what register/account-invite calls. Running it again creates a NEW
  // personal workspace for the user; that workspace must also contain exactly one
  // Getting started page — the bootstrap must never emit two.
  const { rows } = await superC.query<{ ws: string }>(
    `SELECT public.bootstrap_user_workspace($1, 'S3 Onboard Again') AS ws`,
    [userId],
  );
  assert.equal(rows.length, 1, 'bootstrap returned one workspace');
  const secondWs = rows[0].ws;

  const { rows: pageRows } = await superC.query<{ title: string; n: number }>(
    `SELECT title, count(*)::int AS n FROM pages WHERE workspace_id = $1 GROUP BY title`,
    [secondWs],
  );
  assert.equal(pageRows.length, 1, `expected one distinct page in the new workspace: ${JSON.stringify(pageRows)}`);
  assert.equal(pageRows[0].title, 'Getting started');
  assert.equal(pageRows[0].n, 1, 'exactly one Getting started page');

  const { rows: blockRows } = await superC.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM blocks b
      JOIN pages p ON p.id = b.page_id
      WHERE p.workspace_id = $1 AND b.type = 'doc'`,
    [secondWs],
  );
  assert.equal(blockRows[0].n, 1, 'exactly one doc block');
});

test('existing workspaces are untouched: the owner workspace keeps its onboarding page only', async () => {
  const { rows } = await superC.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pages WHERE workspace_id = $1`,
    [workspaceId],
  );
  assert.equal(rows[0].n, 1, 'owner workspace still has exactly its one onboarding page');
});

test('registration compensates on bootstrap failure so a retry with the same email succeeds', async () => {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s3retry-${uniq}@example.com`;

  process.env.TEST_FAIL_WORKSPACE_BOOTSTRAP = '1';
  try {
    const failRes = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email, password: 'password123', name: 'Retry User' },
    });
    assert.equal(failRes.statusCode, 500, failRes.body);
  } finally {
    delete process.env.TEST_FAIL_WORKSPACE_BOOTSTRAP;
  }

  // Compensating delete removed the partial user, so retrying the same email succeeds.
  const retryRes = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: 'Retry User' },
  });
  assert.equal(retryRes.statusCode, 200, `retry register: ${retryRes.body}`);
});
