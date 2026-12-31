// Covers apps/api/src/routes/mcp.ts paths the rest of the suite misses (staging coverage ratchet):
//   - a request with no Authorization header, and the brute-force limiter on well-formed but unknown PATs;
//   - a pages-scoped read connection driving search_pages / list_pages (scope filtering, out-of-scope parent);
//   - a token whose owner belongs to a second workspace: read_page, create_page(parentId), add_comment and
//     list_pages must treat that workspace's pages as "not found" (the token is bound to one workspace).
// Every assertion is on the observable result a client sees.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { ensureRls } from './helpers/rls.ts';
import { SUPER_CFG, addMember, auth, createPage, registerActor, type Actor, type App } from './guests-helpers.ts';

let superC: pg.Client;
let app: App;
let baseUrl: string;
let savedSecretKey: string | undefined;

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetBadTokenLimiter();
  await app.close();
  await superC.end();
});

async function createPat(actor: Actor, scopes: string[]): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/tokens`,
    headers: auth(actor.token),
    payload: { name: 'mcp-gaps', scopes },
  });
  assert.equal(res.statusCode, 201, res.body);
  return (JSON.parse(res.body) as { token: string }).token;
}

async function connect(bearer: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name: 'mcp-gaps-client', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

function textOf(r: unknown): string {
  return ((r as { content: Array<{ text: string }> }).content[0] as { text: string }).text;
}

function isErr(r: unknown): boolean {
  return (r as { isError?: boolean }).isError === true;
}

test('mcp: a pages-scoped read connection only sees its subtree through search_pages and list_pages', async () => {
  const owner = await registerActor(app, 'mcpgap-scope');
  const root = await createPage(app, owner, 'Scoped needle root');
  const child = await createPage(app, owner, 'Scoped needle child', { parentId: root });
  const outside = await createPage(app, owner, 'Outside needle page');

  const created = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.token),
    payload: { name: 'Scoped reader', kind: 'n8n', level: 'read', scope: 'pages', pageIds: [root] },
  });
  assert.equal(created.statusCode, 201, created.body);
  const conn = JSON.parse(created.body) as { token: string };

  const client = await connect(conn.token);
  try {
    const searched = await client.callTool({ name: 'search_pages', arguments: { query: 'needle' } });
    assert.ok(!isErr(searched), textOf(searched));
    const found = (JSON.parse(textOf(searched)) as { items: Array<{ id: string }> }).items.map((i) => i.id);
    assert.ok(found.includes(root), 'in-scope root is searchable');
    assert.ok(!found.includes(outside), 'out-of-scope page is filtered from search');

    const listedRoot = await client.callTool({ name: 'list_pages', arguments: {} });
    assert.ok(!isErr(listedRoot), textOf(listedRoot));
    const rootIds = (JSON.parse(textOf(listedRoot)) as { items: Array<{ id: string }> }).items.map((i) => i.id);
    assert.ok(rootIds.includes(root));
    assert.ok(!rootIds.includes(outside), 'out-of-scope page is filtered from list');

    const listedChildren = await client.callTool({ name: 'list_pages', arguments: { parentId: root } });
    assert.ok(!isErr(listedChildren), textOf(listedChildren));
    const childIds = (JSON.parse(textOf(listedChildren)) as { items: Array<{ id: string }> }).items.map((i) => i.id);
    assert.deepEqual(childIds, [child]);

    const badParent = await client.callTool({ name: 'list_pages', arguments: { parentId: outside } });
    assert.ok(isErr(badParent));
    assert.equal(textOf(badParent), 'Parent page not found.');
  } finally {
    await client.close();
  }
});

test('mcp: a token never reaches a page of another workspace its owner also belongs to', async () => {
  const userA = await registerActor(app, 'mcpgap-a');
  const ownerB = await registerActor(app, 'mcpgap-b');
  await addMember(app, ownerB, userA, 'editor');
  const foreign = await createPage(app, ownerB, 'Foreign page', { visibility: 'workspace' });

  const readTok = await createPat(userA, ['workspace:read', 'pages:read', 'blocks:read']);
  const writeTok = await createPat(userA, ['pages:write', 'blocks:write']);
  const commentTok = await createPat(userA, ['pages:write']);

  const reader = await connect(readTok);
  const writer = await connect(writeTok);
  const commenter = await connect(commentTok);
  try {
    const read = await reader.callTool({ name: 'read_page', arguments: { pageId: foreign } });
    assert.ok(isErr(read));
    assert.equal(textOf(read), 'Page not found.');

    const created = await writer.callTool({
      name: 'create_page',
      arguments: { title: 'Child of foreign', parentId: foreign },
    });
    assert.ok(isErr(created));
    assert.equal(textOf(created), 'Parent page not found.');

    const comment = await commenter.callTool({ name: 'add_comment', arguments: { pageId: foreign, text: 'hi' } });
    assert.ok(isErr(comment));
    assert.equal(textOf(comment), 'Page not found.');

    const missing = await commenter.callTool({ name: 'add_comment', arguments: { pageId: 'no-such-page-id', text: 'hi' } });
    assert.ok(isErr(missing));
    assert.equal(textOf(missing), 'Page not found.');

    // No comment landed on the foreign page.
    const rows = await superC.query(`SELECT count(*)::int AS n FROM comments WHERE page_id = $1`, [foreign]);
    assert.equal(rows.rows[0].n, 0);
  } finally {
    await reader.close();
    await writer.close();
    await commenter.close();
  }
});

test('mcp: no Authorization header is a 401, and repeated unknown well-formed tokens are rate limited', async () => {
  resetBadTokenLimiter();
  const noHeader = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(noHeader.status, 401);
  const noHeaderBody = (await noHeader.json()) as { error: { code: string } };
  assert.equal(noHeaderBody.error.code, 'invalid_token');

  const unknown = `jotbury_pat_${'A'.repeat(43)}`;
  const call = () =>
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${unknown}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  let limited: Response | null = null;
  for (let i = 0; i < 40 && !limited; i++) {
    const res = await call();
    if (res.status === 429) limited = res;
    else assert.equal(res.status, 401);
  }
  assert.ok(limited, 'the bad-token limiter must eventually answer 429');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  const body = (await limited.json()) as { error: { code: string } };
  assert.equal(body.error.code, 'rate_limited');
  resetBadTokenLimiter();
});
