// Export of the editing-feel blocks (table of contents, columns, code languages) through the real export route.
// The same shared renderers run under this suite and under packages/shared, and the staging gate merges the two
// coverage reports, so every branch they take has to be taken here too.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { exportWorkspaceZip, MAX_EXPORT_PAGE_BYTES } from '../src/export/service.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';

type App = ReturnType<typeof buildApp>;

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

let superC: pg.Client;
let app: App;

interface Actor {
  userId: string;
  jwt: string;
  workspaceId: string;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `toc-${label}-${uniq}@example.com`, password: 'password123', name: `Toc ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  const workspaces = JSON.parse(ws.body) as Array<{ id: string }>;
  return { userId: body.user.id, jwt: body.accessToken, workspaceId: workspaces[0].id };
}

async function createPage(actor: Actor, title: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(actor.jwt),
    payload: { workspaceId: actor.workspaceId, title },
  });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { id: string }).id;
}

async function exportText(actor: Actor, pageId: string, format: 'md' | 'html'): Promise<string> {
  const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=${format}`, headers: auth(actor.jwt) });
  assert.equal(res.statusCode, 200, res.body);
  return res.body;
}

const text = (t: string) => ({ type: 'text', text: t });
const heading = (level: number, ...content: unknown[]) => ({ type: 'heading', attrs: { level }, content });

test('export of a page stored through the REST endpoint renders toc, columns and code languages', async () => {
  const owner = await registerActor('rest');
  const pageId = await createPage(owner, 'Blocks page');
  const doc = {
    type: 'doc',
    content: [
      { type: 'tableOfContents' },
      heading(1, text('Intro')),
      heading(2, text('Line one'), { type: 'hardBreak' }, text('line two')),
      { type: 'heading', attrs: { level: 2 } }, // no content key at all
      heading(3, text('   ')), // blank text: not listed
      heading(4, text('Level four')), // H4 is never listed
      {
        type: 'columnList',
        content: [
          { type: 'column', content: [{ type: 'paragraph', content: [text('left')] }] },
          { type: 'column', content: [{ type: 'paragraph', content: [text('right')] }] },
        ],
      },
      { type: 'codeBlock', attrs: { language: 'js' }, content: [text('let a = 1')] },
      { type: 'codeBlock', attrs: { language: 'brainfuck' }, content: [text('+++')] },
    ],
  };
  const put = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(put.statusCode, 200, put.body);

  const md = await exportText(owner, pageId, 'md');
  assert.ok(md.includes('- Intro\n  - Line one line two\n'), md);
  assert.ok(!md.includes('Level four\n  -'), 'H4 is not in the table of contents');
  assert.ok(md.includes('left\n\nright'), 'columns follow each other, left to right');
  assert.ok(md.includes('```javascript\nlet a = 1\n```'));
  assert.ok(md.includes('```\n+++\n```'), 'an unknown language falls back to a plain fence');

  const html = await exportText(owner, pageId, 'html');
  assert.ok(
    html.includes('<nav class="toc" aria-label="Table of contents"><ul><li class="toc-l1">Intro</li><li class="toc-l2">Line one line two</li></ul></nav>'),
    html,
  );
  assert.ok(html.includes('<div class="columns"><div class="column"><p>left</p></div><div class="column"><p>right</p></div></div>'));
  assert.ok(html.includes('<code class="language-javascript">let a = 1</code>'));
  assert.ok(html.includes('<pre><code>+++</code></pre>'));
});

function nest(type: string, depth: number, inner: unknown): unknown {
  let node = inner;
  for (let i = 0; i < depth; i++) node = { type, content: [node] };
  return node;
}

test('export tolerates stored documents the sanitiser would no longer accept (legacy depth, malformed text)', async () => {
  const owner = await registerActor('legacy');
  const pageId = await createPage(owner, 'Legacy page');
  const doc = {
    type: 'doc',
    content: [
      { type: 'tableOfContents' },
      heading(1, text('Visible')),
      // headings deeper than the table of contents looks are left out
      nest('blockquote', 66, heading(1, text('Too deep'))),
      // a heading whose own text sits deeper than the text walker goes yields no entry
      heading(2, nest('blockquote', 66, text('Buried'))),
      // inline junk inside a heading: a text node with no string, a nested leaf
      heading(2, { type: 'text' }, { type: 'text', text: 7 }, text('kept')),
    ],
  };
  await superC.query(
    `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, created_by)
     VALUES ($1, $2, $3, 'V', 'doc', $4, $5)`,
    [crypto.randomUUID(), pageId, owner.workspaceId, JSON.stringify(doc), owner.userId],
  );

  const md = await exportText(owner, pageId, 'md');
  assert.ok(md.includes('- Visible\n  - kept\n'), md);
  assert.ok(!md.split('\n').some((l) => /^\s*- (Buried|Too deep)$/.test(l)));

  const html = await exportText(owner, pageId, 'html');
  assert.ok(html.includes('<li class="toc-l1">Visible</li><li class="toc-l2">kept</li></ul></nav>'), html);
  assert.ok(!html.includes('<li class="toc-l1">Too deep</li>'));
  assert.ok(!html.includes('<li class="toc-l2">Buried</li>'));
});

test('many table of contents blocks list the headings once and the contents stay capped (REST path)', async () => {
  const owner = await registerActor('many');
  const pageId = await createPage(owner, 'Many tocs');
  const headings = Array.from({ length: 700 }, (_, i) => heading(1, text(`H${i} ${'q'.repeat(300)}`)));
  const doc = {
    type: 'doc',
    content: [...Array.from({ length: 400 }, () => ({ type: 'tableOfContents' })), ...headings],
  };
  const put = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(put.statusCode, 200, put.body);

  const html = await exportText(owner, pageId, 'html');
  assert.equal(html.split('<nav class="toc"').length - 1, 1);
  assert.equal(html.split('<li class="toc-l1">').length - 1, 500);
  assert.ok(!html.includes('q'.repeat(201) + '</li>'), 'entry text is cut to 200 characters');
  assert.ok(html.length < 1_000_000, `html length ${html.length}`);

  const md = await exportText(owner, pageId, 'md');
  assert.equal(md.split('\n').filter((l) => /^- H\d+ q+$/.test(l) && l.length <= 210).length, 500);
});

async function insertDoc(owner: Actor, pageId: string, doc: unknown): Promise<void> {
  await superC.query(
    `INSERT INTO blocks (id, page_id, workspace_id, position, type, content, created_by)
     VALUES ($1, $2, $3, 'V', 'doc', $4, $5)`,
    [crypto.randomUUID(), pageId, owner.workspaceId, JSON.stringify(doc), owner.userId],
  );
}

test('a page whose export would be over the size limit is refused with 413 (page and workspace paths)', async () => {
  const owner = await registerActor('big');
  const pageId = await createPage(owner, 'Huge page');
  const chunk = 'x'.repeat(100_000);
  const paragraphs = Array.from({ length: Math.ceil(MAX_EXPORT_PAGE_BYTES / chunk.length) + 2 }, () => ({
    type: 'paragraph',
    content: [text(chunk)],
  }));
  await insertDoc(owner, pageId, { type: 'doc', content: paragraphs });

  for (const format of ['md', 'html'] as const) {
    const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=${format}`, headers: auth(owner.jwt) });
    assert.equal(res.statusCode, 413, `${format}: ${res.body.slice(0, 200)}`);
    assert.equal(JSON.parse(res.body).error, 'page export exceeds maximum size limit');
  }

  // The workspace archive refuses the same page: its stream ends with the limit error.
  const { stream } = await exportWorkspaceZip(owner.userId, owner.workspaceId);
  const err = await new Promise<Error>((resolve, reject) => {
    stream.on('error', resolve);
    stream.on('end', () => reject(new Error('stream ended without the size error')));
    stream.resume();
  });
  assert.equal(err.message, 'page export exceeds maximum size limit');
});

test('a page just under the size limit still exports', async () => {
  const owner = await registerActor('edge');
  const pageId = await createPage(owner, 'Large page');
  const chunk = 'y'.repeat(100_000);
  await insertDoc(owner, pageId, {
    type: 'doc',
    content: Array.from({ length: 150 }, () => ({ type: 'paragraph', content: [text(chunk)] })),
  });
  const res = await app.inject({ method: 'GET', url: `/pages/${pageId}/export?format=md`, headers: auth(owner.jwt) });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.length > 15_000_000);
});
