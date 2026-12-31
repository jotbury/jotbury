import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { flushMailJobs } from '../src/mail/notify.ts';
import { CODE_LANGUAGES } from '@jotbury/shared';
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

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  workspaceId: string;
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `feel2-${label}-${uniq}@example.com`;
  const name = `Feel2 ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    name,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function createPageAs(
  app: App,
  actor: Actor,
  workspaceId: string,
  title: string,
  opts?: { visibility?: 'workspace' | 'private' },
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: opts?.visibility ? `/workspaces/${workspaceId}/pages` : '/pages',
    headers: auth(actor.token),
    payload: opts?.visibility ? { title, visibility: opts.visibility } : { workspaceId, title },
  });
  assert.equal(res.statusCode, 200, `createPage ${title}: ${res.body}`);
  return (JSON.parse(res.body) as { id: string }).id;
}

let app: App;
let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);

  app = buildApp();
  await app.ready();
});

after(async () => {
  await flushMailJobs();
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

const H = (level: number, text: string, extra: Record<string, unknown> = {}) => ({
  type: 'heading',
  attrs: { level, ...extra },
  content: [{ type: 'text', text }],
});
const P = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const COL = (...blocks: unknown[]) => ({ type: 'column', content: blocks });
const CODE = (language: unknown, text = 'x') => ({
  type: 'codeBlock',
  attrs: { language },
  content: [{ type: 'text', text }],
});

const LANGUAGE_IDS = CODE_LANGUAGES.map((l) => l.id).filter((id) => id !== '');

async function roundTrip(owner: Actor, pageId: string, doc: unknown): Promise<Array<Record<string, any>>[]> {
  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const created = JSON.parse(res.body) as { id: string; position: string; content: string };
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token } = JSON.parse(shareRes.body) as { token: string };
  const shareWrite = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: { blockId: created.id, position: created.position, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(shareWrite.statusCode, 200, shareWrite.body);
  const viaShare = (JSON.parse(shareWrite.body) as { content: string }).content;
  // Both write paths must produce the same stored document; return it once per path.
  assert.equal(viaShare, created.content);
  // And reading it back over REST returns the stored form unchanged.
  const read = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(owner.token) });
  assert.equal(read.statusCode, 200, read.body);
  const blocks = JSON.parse(read.body) as Array<{ type: string; content: string }>;
  const stored = blocks.find((b) => b.type === 'doc');
  assert.equal(stored?.content, created.content);
  return [JSON.parse(created.content).content];
}

test('code blocks keep only languages from the fixed list on the auth and share paths', async () => {
  const owner = await registerActor(app, 'code');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Code languages');
  const doc = {
    type: 'doc',
    content: [
      ...LANGUAGE_IDS.map((id) => CODE(id)),
      CODE('js'),
      CODE('C++'),
      CODE('brainfuck'),
      CODE('"><script>alert(1)</script>'),
      CODE(42),
      CODE(null),
      { type: 'codeBlock', attrs: { language: 'python', onclick: 'x', class: 'evil' }, content: [{ type: 'text', text: 'y' }] },
    ],
  };
  const [saved] = await roundTrip(owner, pageId, doc);
  const langs = saved.map((n) => n.attrs.language);
  assert.deepEqual(langs.slice(0, LANGUAGE_IDS.length), LANGUAGE_IDS);
  assert.deepEqual(langs.slice(LANGUAGE_IDS.length), ['javascript', 'cpp', null, null, null, null, 'python']);
  assert.deepEqual(saved[saved.length - 1].attrs, { language: 'python' });
});

test('toggle headings: H1 to H3 keep collapsible and open, H4 cannot be a toggle, hostile values dropped', async () => {
  const owner = await registerActor(app, 'toggleh');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Toggle headings');
  const doc = {
    type: 'doc',
    content: [
      H(1, 'a', { collapsible: true, open: false }),
      H(2, 'b', { collapsible: true, open: true }),
      H(3, 'c', { collapsible: true }),
      H(4, 'd', { collapsible: true, open: false }),
      H(2, 'e', { collapsible: 'yes', open: 1, style: 'x', onclick: 'y' }),
    ],
  };
  const [saved] = await roundTrip(owner, pageId, doc);
  assert.deepEqual(saved[0].attrs, { level: 1, collapsible: true, open: false });
  assert.deepEqual(saved[1].attrs, { level: 2, collapsible: true, open: true });
  assert.deepEqual(saved[2].attrs, { level: 3, collapsible: true });
  assert.deepEqual(saved[3].attrs, { level: 4, collapsible: false, open: false });
  assert.deepEqual(saved[4].attrs, { level: 2 });
});

test('columns: 2 to 5 columns kept as stored, more are folded into the fifth, one is dropped, hostile attrs stripped', async () => {
  const owner = await registerActor(app, 'cols');
  const pageId = await createPageAs(app, owner, owner.workspaceId, 'Columns');
  const doc = {
    type: 'doc',
    content: [
      { type: 'columnList', content: [COL(P('a')), COL(P('b'))] },
      { type: 'columnList', content: [COL(P('a')), COL(P('b')), COL(P('c'))] },
      {
        type: 'columnList',
        attrs: { columns: 9, style: 'x' },
        content: [COL(P('1')), COL(P('2')), COL(P('3')), COL(P('4'), P('4b')), COL(P('5'))],
      },
      { type: 'columnList', content: [COL(P('s1')), COL(P('s2')), COL(P('s3')), COL(P('s4')), COL(P('s5')), COL(P('s6'), P('s6b')), COL(P('s7'))] },
      { type: 'columnList', content: [COL(P('lonely'))] },
      {
        type: 'columnList',
        content: [
          { type: 'column', attrs: { width: '90%', style: 'x' }, content: [P('w')] },
          COL(
            { type: 'columnList', content: [COL(P('n1')), COL(P('n2'))] },
            { type: 'text', text: 'stray' },
            { type: 'script', content: [] },
          ),
        ],
      },
      { type: 'tableOfContents', attrs: { level: 9, evil: true }, content: [P('smuggled')] },
    ],
  };
  const [saved] = await roundTrip(owner, pageId, doc);
  assert.equal(saved.length, 6);
  const counts = saved.slice(0, 4).map((n) => n.content.length);
  assert.deepEqual(counts, [2, 3, 5, 5]);
  const texts = (col: { content: Array<{ content: Array<{ text: string }> }> }) => col.content.map((n) => n.content[0].text);
  // A stored 5-column layout keeps every column as it is (pages from before 2026-11-27).
  assert.deepEqual(saved[2].content.map(texts), [['1'], ['2'], ['3'], ['4', '4b'], ['5']]);
  assert.equal(saved[2].attrs, undefined);
  assert.equal(saved[2].content[0].attrs, undefined);
  // Beyond five (only a hand-made request): folded into the fifth, nothing lost.
  assert.deepEqual(texts(saved[3].content[4]), ['s5', 's6', 's6b', 's7']);
  // The lonely one-column layout is dropped; the next layout follows.
  assert.equal(saved[4].type, 'columnList');
  assert.equal(saved[4].content[0].attrs, undefined);
  assert.deepEqual(saved[4].content[1].content, [{ type: 'paragraph' }]);
  assert.deepEqual(saved[5], { type: 'tableOfContents' });
});
