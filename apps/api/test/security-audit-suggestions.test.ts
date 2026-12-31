// Jotbury — regression tests for WH-08 of the 2026-11-24 security audit: accepting a suggestion must apply it as the
// kind of change it is, not always replace the target page's whole document.
//
//  replace  the default (and every row that existed before the `kind` column): the page is replaced, as before
//  append   a hook "append" at suggest level: the appended content is merged into the page as it is NOW
//  create   a hook "create" at suggest level: accepting creates a new child page and leaves the parent alone

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';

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

let app: App;
let superC: pg.Client;
let savedSecretKey: string | undefined;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function doc(...paragraphs: string[]) {
  return {
    type: 'doc',
    content: paragraphs.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
  };
}

async function registerOwner(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `audit-sug-${label}-${uniq}@example.com`, password: 'password123', name: `Audit ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { jwt: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function pageWithText(owner: { jwt: string; workspaceId: string }, title: string, text: string) {
  const page = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/pages`,
        headers: auth(owner.jwt),
        payload: { title },
      })
    ).body,
  ) as { id: string };
  await putDoc(owner, page.id, doc(text));
  return page;
}

async function putDoc(owner: { jwt: string }, pageId: string, document: unknown) {
  // The page body is one `doc` block; replace its content through the public content route of an edit connection
  // is not needed here: the owner's own block API is enough.
  const blocks = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(owner.jwt) })).body) as Array<{
    id: string;
    type: string;
    version: number;
  }>;
  const existing = blocks.find((b) => b.type === 'doc');
  if (existing) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/blocks/${existing.id}`,
      headers: auth(owner.jwt),
      payload: { content: JSON.stringify(document), baseVersion: existing.version },
    });
    assert.equal(res.statusCode, 200, res.body);
  } else {
    const res = await app.inject({
      method: 'POST',
      url: '/blocks',
      headers: auth(owner.jwt),
      payload: { pageId, type: 'doc', content: JSON.stringify(document) },
    });
    assert.equal(res.statusCode, 200, res.body);
  }
}

async function pageText(owner: { jwt: string }, pageId: string): Promise<string> {
  const blocks = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(owner.jwt) })).body) as Array<{
    type: string;
    content: string;
  }>;
  const d = blocks.find((b) => b.type === 'doc');
  return d ? (d.content.match(/"text":"([^"]*)"/g) ?? []).map((m) => m.slice(8, -1)).join('|') : '';
}

async function suggestConnection(owner: { jwt: string; workspaceId: string }) {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { name: 'Suggest bot', kind: 'n8n', level: 'suggest' },
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as { id: string; signingSecret: string };
}

async function hook(conn: { id: string; signingSecret: string }, payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  return app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: {
      'content-type': 'application/json',
      'x-jotbury-signature': signWebhookPayload(conn.signingSecret, ts, body),
      'x-jotbury-timestamp': ts,
      'x-jotbury-delivery': `audit-${crypto.randomUUID()}`,
    },
    payload: body,
  });
}

async function accept(owner: { jwt: string }, suggestionId: string) {
  return app.inject({ method: 'POST', url: `/suggestions/${suggestionId}/accept`, headers: auth(owner.jwt) });
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetHookRateLimiter();
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('WH-08: an accepted append suggestion adds to the page as it is now, keeping edits made since it was sent', async () => {
  resetHookRateLimiter();
  const owner = await registerOwner('append');
  const page = await pageWithText(owner, 'Notes', 'original line');
  const conn = await suggestConnection(owner);

  const sent = await hook(conn, { action: 'append', pageId: page.id, document: doc('appended line'), summary: 'a note from the bot' });
  assert.equal(sent.statusCode, 202, sent.body);
  const suggestion = (JSON.parse(sent.body) as { suggestion: { id: string; kind: string } }).suggestion;
  assert.equal(suggestion.kind, 'append');
  assert.equal((JSON.parse(sent.body) as { suggestion: { summary: string } }).suggestion.summary, 'a note from the bot');

  // A person keeps editing the page before the suggestion is reviewed.
  await putDoc(owner, page.id, doc('original line', 'typed after the suggestion arrived'));

  const accepted = await accept(owner, suggestion.id);
  assert.equal(accepted.statusCode, 200, accepted.body);
  const text = await pageText(owner, page.id);
  assert.ok(text.includes('typed after the suggestion arrived'), `the later edit survived: ${text}`);
  assert.ok(text.includes('appended line'), `the appended line was added: ${text}`);
  assert.ok(text.includes('original line'), text);
});

test('WH-08: an accepted create suggestion makes a new child page and leaves the parent page alone', async () => {
  resetHookRateLimiter();
  const owner = await registerOwner('create');
  const parent = await pageWithText(owner, 'Parent', 'parent text stays');
  const conn = await suggestConnection(owner);

  const sent = await hook(conn, { action: 'create', parentId: parent.id, title: 'Proposed child', document: doc('child body') });
  assert.equal(sent.statusCode, 202, sent.body);
  const suggestion = (JSON.parse(sent.body) as { suggestion: { id: string; kind: string } }).suggestion;
  assert.equal(suggestion.kind, 'create');

  const accepted = await accept(owner, suggestion.id);
  assert.equal(accepted.statusCode, 200, accepted.body);
  const createdPageId = (JSON.parse(accepted.body) as { createdPageId?: string }).createdPageId;
  assert.ok(createdPageId, 'the reply names the new page');

  assert.equal(await pageText(owner, parent.id), 'parent text stays', 'the parent page was not overwritten');
  const child = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${createdPageId}`, headers: auth(owner.jwt) })).body) as {
    title: string;
    parentId: string;
  };
  assert.equal(child.title, 'Proposed child');
  assert.equal(child.parentId, parent.id);
  assert.equal(await pageText(owner, createdPageId!), 'child body');
});

test('WH-08: a suggestion row that predates the kind column (kind defaulted) is still applied as a full replace', async () => {
  const owner = await registerOwner('legacy');
  const page = await pageWithText(owner, 'Legacy', 'old text');
  const conn = await suggestConnection(owner);

  // A row written the way the old code wrote it: no `kind` given.
  const id = crypto.randomUUID();
  await superC.query(
    `INSERT INTO page_suggestions (id, workspace_id, page_id, connection_id, proposed_content, status)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')`,
    [id, owner.workspaceId, page.id, conn.id, JSON.stringify(doc('replacement text'))],
  );
  const kind = await superC.query<{ kind: string }>(`SELECT kind FROM page_suggestions WHERE id = $1`, [id]);
  assert.equal(kind.rows[0].kind, 'replace', 'old rows get the default kind');

  const accepted = await accept(owner, id);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(await pageText(owner, page.id), 'replacement text', 'applied exactly as before: the page is replaced');
});

test('review 3: a hook append, a suggested append and its acceptance refuse a stored page body they cannot read, and leave it as it was', async () => {
  resetHookRateLimiter();
  const owner = await registerOwner('badstore');
  const page = await pageWithText(owner, 'Notes', 'original line');
  const edit = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/connections`,
        headers: auth(owner.jwt),
        payload: { name: 'Edit bot', kind: 'n8n', level: 'edit' },
      })
    ).body,
  ) as { id: string; signingSecret: string };
  const suggest = await suggestConnection(owner);
  const stored = () => superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [page.id]);

  // a suggestion made while the page is fine, then the stored body goes bad before it is accepted
  const sent = await hook(suggest, { action: 'append', pageId: page.id, document: doc('appended line') });
  assert.equal(sent.statusCode, 202, sent.body);
  const suggestionId = (JSON.parse(sent.body) as { suggestion: { id: string } }).suggestion.id;

  for (const bad of ['{not json', '[]', 'null', '{"type":"paragraph"}', '{"type":"doc","content":[{"type":"mystery","content":[{"type":"paragraph","content":[{"type":"text","text":"deep"}]}]}]}', '{"type":"doc","content":[{"type":"paragraph","attrs":{"onclick":"x"},"content":[{"type":"text","text":"a"}]}]}']) {
    await superC.query(`UPDATE blocks SET content = $1 WHERE page_id = $2 AND type = 'doc'`, [bad, page.id]);
    const direct = await hook(edit, { action: 'append', pageId: page.id, document: doc(`overwrites? ${bad}`) });
    assert.equal(direct.statusCode, 400, `edit append over ${bad}: ${direct.body}`);
    const proposed = await hook(suggest, { action: 'append', pageId: page.id, document: doc(`overwrites too? ${bad}`) });
    assert.equal(proposed.statusCode, 400, `suggest append over ${bad}: ${proposed.body}`);
    const accepted = await accept(owner, suggestionId);
    assert.equal(accepted.statusCode, 400, `accept over ${bad}: ${accepted.body}`);
    assert.equal((await stored()).rows[0].content, bad, 'the stored text is untouched');
  }
});

test('review3 1: parallel edit-level hook appends all land (none is lost to a read before the lock)', async () => {
  resetHookRateLimiter();
  const owner = await registerOwner('parallel');
  const page = await pageWithText(owner, 'Notes', 'base');
  const edit = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: `/workspaces/${owner.workspaceId}/connections`,
        headers: auth(owner.jwt),
        payload: { name: 'Parallel bot', kind: 'n8n', level: 'edit' },
      })
    ).body,
  ) as { id: string; signingSecret: string };
  const n = 8;
  const results = await Promise.all(Array.from({ length: n }, (_, i) => hook(edit, { action: 'append', pageId: page.id, document: doc(`line ${i}`) })));
  assert.deepEqual(results.map((r) => r.statusCode), Array(n).fill(200), results.map((r) => r.body).join(' '));
  const text = await pageText(owner, page.id);
  for (let i = 0; i < n; i++) assert.ok(text.includes(`line ${i}`), `line ${i} present: ${text}`);
  assert.ok(text.includes('base'));
});
