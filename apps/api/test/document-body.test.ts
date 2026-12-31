// Every page that live editing accepts can be stored over REST, by every route that takes a whole page; one that live
// editing could not open is refused; none of these routes reads a large body for a caller it does not know; and a small page
// is stored although its sender is gone at once.

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { signAccessToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { closeAllCollabRooms, MAX_YDOC_BYTES } from '../src/collab/rooms.ts';
import { closeDatabasePools } from '../src/db.ts';
import { BODY_LIMIT, DOCUMENT_BODY_LIMIT, MAX_JSON_PARTS, MAX_PAGE_BYTES, partsCounter } from '../src/page-size.ts';
import { linksCounted } from '../src/share/written.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { type Actor, auth, createPage, paragraph, registerActor, shareWithGuest, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { head, sendAndLeave, whole, withoutAnswers } from './helpers/gone.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

process.env.JOTBURY_GUESTS = '1';

type Doc = { type: 'doc'; content: object[] };
/** A page of program code whose JSON takes `bytes`, exactly: of all real text, code grows most inside a request. */
function codePage(bytes: number): Doc {
  const block = (text: string) => ({ type: 'codeBlock', attrs: { language: null }, content: [{ type: 'text', text }] });
  const full = block('if (a === "x") {\n\treturn "\\\\d+";\n}\n'.repeat(4000));
  const size = (doc: Doc) => Buffer.byteLength(JSON.stringify(doc));
  const of = (count: number, rest: number): Doc => ({ type: 'doc', content: [block('x'.repeat(rest)), ...Array.from({ length: count }, () => full)] });
  const count = Math.floor(bytes / size(of(1, 0))); // the rest stays below 200,000 characters, where a text is cut
  return of(count, bytes - size(of(count, 0)));
}

let app: ReturnType<typeof buildApp>;
let limited: ReturnType<typeof buildApp>; // with the request limits on, as in production
let superC: pg.Client;
let port: number;
let ann: Actor;
let gus: Actor;
let key: string;
let suggester: string;
let largest: Doc;
let tooLarge: Doc;
const errors: string[] = []; // that ended a request

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  app.addHook('onError', async (_request, _reply, error) => void errors.push(error.message));
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  limited = buildApp({ rateLimitMax: 300 });
  await limited.listen({ port: 0, host: '127.0.0.1' });
  ann = await registerActor(app, 'big-ann');
  gus = await registerActor(app, 'big-gus');
  const scopes = ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'];
  process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32).toString('base64'); // connections need one
  key = (await call('POST', `/workspaces/${ann.workspaceId}/tokens`, ann.token, { name: 'job', scopes })).token;
  suggester = (await call('POST', `/workspaces/${ann.workspaceId}/connections`, ann.token, { name: 'bot', kind: 'custom', level: 'suggest' })).token;
  largest = codePage(MAX_PAGE_BYTES);
  tooLarge = codePage(MAX_PAGE_BYTES + 1);
});

beforeEach(() => resetBadTokenLimiter());

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await limited?.close();
  await superC?.end();
  await closeDatabasePools();
});

async function call(method: 'POST' | 'GET' | 'DELETE', url: string, token: string, payload?: object): Promise<any> {
  const res = await app.inject({ method, url, headers: auth(token), payload });
  assert.ok(res.statusCode < 300, `${url}: ${res.body}`);
  return JSON.parse(res.body);
}

async function storedDoc(pageId: string): Promise<string> {
  const { rows } = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [pageId]);
  assert.equal(rows.length, 1);
  return rows[0].content as string;
}

interface Target {
  method: 'POST' | 'PATCH' | 'PUT';
  url: string;
  token: string | null;
  body: (doc: Doc) => object;
  stored: () => Promise<string>;
}

/** Every route that takes a whole page, each with a page of its own. */
const routes: Record<string, () => Promise<Target>> = {
  'POST /blocks': async () => {
    const page = await createPage(app, ann, 'P');
    return { method: 'POST', url: '/blocks', token: ann.token, body: (doc) => ({ pageId: page, type: 'doc', content: JSON.stringify(doc) }), stored: () => storedDoc(page) };
  },
  'PATCH /blocks/:id': () => editing(ann),
  'POST /blocks, a guest': async () => {
    const page = await createPage(app, ann, 'P');
    assert.equal((await shareWithGuest(app, ann, page, gus, 'editor')).statusCode, 200);
    return { method: 'POST', url: '/blocks', token: gus.token, body: (doc) => ({ pageId: page, type: 'doc', content: JSON.stringify(doc) }), stored: () => storedDoc(page) };
  },
  'PATCH /blocks/:id, a guest': () => editing(gus),
  'PUT /v1/pages/:id/content': async () => {
    const page = await createPage(app, ann, 'P');
    return { method: 'PUT', url: `/v1/pages/${page}/content`, token: key, body: (document) => ({ document }), stored: () => storedDoc(page) };
  },
  'PATCH /v1/pages/:id/content': async () => {
    const page = await createPage(app, ann, 'P');
    return { method: 'PATCH', url: `/v1/pages/${page}/content`, token: key, body: ({ content }) => ({ op: 'insert_after', content }), stored: () => storedDoc(page) };
  },
  'POST /v1/databases/:id/rows': async () => {
    const db = await call('POST', `/workspaces/${ann.workspaceId}/databases`, ann.token, { name: 'D' });
    const stored = async () => {
      const { rows } = await superC.query('SELECT id FROM pages WHERE database_id = $1', [db.id]);
      return storedDoc(rows[0].id as string);
    };
    return { method: 'POST', url: `/v1/databases/${db.id}/rows`, token: key, body: (document) => ({ values: {}, document }), stored };
  },
  'POST /v1/pages/:id/suggestions': async () => {
    const page = await createPage(app, ann, 'P', { visibility: 'workspace' });
    const stored = async () => JSON.stringify((await superC.query('SELECT proposed_content FROM page_suggestions WHERE page_id = $1', [page])).rows[0].proposed_content);
    return { method: 'POST', url: `/v1/pages/${page}/suggestions`, token: suggester, body: (document) => ({ document }), stored };
  },
  'POST /share/:token/blocks': async () => {
    const page = await createPage(app, ann, 'P');
    const { id } = await writeDoc(app, ann, page, paragraph('shared'));
    const link = await call('POST', `/pages/${page}/share`, ann.token, { permission: 'edit' });
    const body = (doc: Doc) => ({ blockId: id, position: 'V', type: 'doc', content: JSON.stringify(doc) });
    return { method: 'POST', url: `/share/${link.token}/blocks`, token: null, body, stored: () => storedDoc(page) };
  },
};

async function editing(who: Actor): Promise<Target> {
  const page = await createPage(app, ann, 'P');
  if (who !== ann) assert.equal((await shareWithGuest(app, ann, page, who, 'editor')).statusCode, 200);
  const { id } = await writeDoc(app, ann, page, paragraph('before'));
  return { method: 'PATCH', url: `/blocks/${id}`, token: who.token, body: (doc) => ({ content: JSON.stringify(doc) }), stored: () => storedDoc(page) };
}

/** The same kind of token as this one, of a session, an API token or a connection that has ended. */
async function ended(token: string): Promise<string> {
  if (token !== key && token !== suggester) return signAccessToken({ ...verifyAccessToken(token), sid: randomUUID() }, 60);
  const [kind, options] = token === key ? ['tokens', { scopes: ['pages:write', 'blocks:write', 'databases:write'] }] : ['connections', { kind: 'custom', level: 'suggest' }];
  const made = await call('POST', `/workspaces/${ann.workspaceId}/${kind}`, ann.token, { name: 'old', ...(options as object) });
  await call('DELETE', `/${kind}/${made.id}`, ann.token);
  return made.token;
}

/** Announces a body of `length` bytes, sends only its first byte, and returns the status of the answer. */
function announce({ method, url }: Pick<Target, 'method' | 'url'>, token: string | null, length: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const headers = ['host: localhost', 'content-type: application/json', `content-length: ${length}`, ...(token ? [`authorization: Bearer ${token}`] : [])];
      socket.write(`${method} ${url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n{`);
    });
    const give = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer: the server waits for the body (${url})`));
    }, 3000);
    socket.on('error', reject).once('data', (answer) => {
      clearTimeout(give);
      socket.destroy();
      resolve(Number(/^HTTP\/1.1 (\d+)/.exec(answer.toString())![1]));
    });
  });
}

test('a page may be as large over REST as in live editing', () => {
  assert.equal(MAX_PAGE_BYTES, MAX_YDOC_BYTES);
});

for (const [name, open] of Object.entries(routes)) {
  test(`${name}: the largest page live editing accepts is stored whole, one byte more is refused`, async () => {
    const target = await open();
    const send = (doc: Doc) =>
      app.inject({ method: target.method, url: target.url, headers: target.token ? auth(target.token) : {}, payload: target.body(doc) });
    // Through a public link the next large page has to wait, so the refused one goes through another.
    const spare = target.token ? target : await open();
    const refused = await app.inject({ method: spare.method, url: spare.url, headers: spare.token ? auth(spare.token) : {}, payload: spare.body(tooLarge) });
    assert.equal(refused.statusCode, 400, refused.body.slice(0, 200));
    assert.match(refused.body, /too deeply nested or too large/);
    const saved = await send(largest);
    assert.ok(saved.statusCode === 200 || saved.statusCode === 201, `${saved.statusCode} ${saved.body.slice(0, 200)}`);
    // Not through assert.deepEqual: it would print 12 MB.
    assert.ok(isDeepStrictEqual(JSON.parse(await target.stored()), largest), 'stored whole');
    assert.equal(await announce(target, target.token, DOCUMENT_BODY_LIMIT + 1), 413);
  });

  test(`${name}: nothing is read of a large body from a caller who is not known`, async () => {
    const target = await open();
    if (target.token === null) {
      const page = await createPage(app, ann, 'P');
      const viewer = await call('POST', `/pages/${page}/share`, ann.token, { permission: 'view' });
      assert.equal(await announce({ method: 'POST', url: `/share/${viewer.token}/blocks` }, null, DOCUMENT_BODY_LIMIT), 403);
      assert.equal(await announce({ method: 'POST', url: '/share/unknown/blocks' }, null, DOCUMENT_BODY_LIMIT), 404);
      assert.equal(await announce({ method: 'POST', url: '/share/un%00known/blocks' }, null, DOCUMENT_BODY_LIMIT), 400);
      return;
    }
    assert.equal(await announce(target, null, DOCUMENT_BODY_LIMIT), 401);
    assert.equal(await announce(target, `${target.token}x`, DOCUMENT_BODY_LIMIT), 401);
    assert.equal(await announce(target, await ended(target.token), BODY_LIMIT + 1), 401);
  });
}

test('every other route keeps its limit of 1 MB', async () => {
  assert.equal(await announce({ method: 'POST', url: '/pages' }, ann.token, BODY_LIMIT + 1), 413);
  assert.equal(await announce({ method: 'POST', url: '/v1/pages' }, key, BODY_LIMIT + 1), 413);
});

test('the largest page stored over REST opens in live editing, with all its text', async () => {
  const page = await createPage(app, ann, 'P');
  await writeDoc(app, ann, page, largest);
  const editor = await connectEditor(`http://127.0.0.1:${port}`, ann.token, page);
  assert.equal(editor.doc.getXmlFragment('default').length, largest.content.length);
  editor.ws.close();
});

test('through a public link only the page itself may be large: the first text of an empty page keeps 1 MB', async () => {
  const large = JSON.stringify(paragraph('é'.repeat(BODY_LIMIT / 2)));
  const post = async (over: object) => {
    const target = await routes['POST /share/:token/blocks']();
    return (await app.inject({ method: 'POST', url: target.url, payload: { ...target.body(paragraph('x') as Doc), ...over } })).statusCode;
  };
  assert.equal(await post({ blockId: 'new', content: large }), 413);
  assert.equal(await post({ type: 'paragraph', content: large }), 413);
  assert.equal(await post({ content: large }), 200);
  assert.equal(await post({ blockId: 'new', type: 'paragraph', content: 'x'.repeat(BODY_LIMIT) }), 409, 'a link adds nothing');

  const empty = await createPage(app, ann, 'P');
  const link = await call('POST', `/pages/${empty}/share`, ann.token, { permission: 'edit' });
  const first = async (content: string) =>
    (await app.inject({ method: 'POST', url: `/share/${link.token}/blocks`, payload: { blockId: 'new', position: 'V', type: 'doc', content } })).statusCode;
  assert.equal(await first(large), 413);
  assert.equal(await first(JSON.stringify(paragraph('x'.repeat(BODY_LIMIT - 1_000)))), 200);

  const page = await createPage(app, ann, 'P');
  const line = await call('POST', '/blocks', ann.token, { pageId: page, type: 'paragraph', content: 'x' });
  const edit = await call('POST', `/pages/${page}/share`, ann.token, { permission: 'edit' });
  const turned = await app.inject({ method: 'POST', url: `/share/${edit.token}/blocks`, payload: { blockId: line.id, position: 'V', type: 'doc', content: large } });
  assert.equal(turned.statusCode, 413, 'another block of the page, turned into a page');
});

test('a page whose JSON fits but which is larger as a live document is refused: nobody could open it', async () => {
  // Single letters, every second one in five formats, take most room in a live document; the plain text makes up the rest.
  const marks = ['bold', 'italic', 'strike', 'code', 'underline'].map((type) => ({ type }));
  const letters = Array.from({ length: 45_000 }, (_, i) => ({ type: 'text', text: 'a', ...(i % 2 ? { marks } : {}) }));
  const plain = { type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(100_000) }] };
  const page = (bytes: number) => {
    const count = Math.floor((bytes - JSON.stringify(letters).length) / 100_100);
    return { type: 'doc', content: [{ type: 'paragraph', content: letters }, ...Array.from({ length: count }, () => plain)] };
  };
  assert.ok(JSON.stringify(page(MAX_PAGE_BYTES)).length <= MAX_PAGE_BYTES);
  const id = await createPage(app, ann, 'P');
  const post = (doc: object) =>
    app.inject({ method: 'POST', url: '/blocks', headers: auth(ann.token), payload: { pageId: id, type: 'doc', content: JSON.stringify(doc) } });
  const refused = await post(page(MAX_PAGE_BYTES));
  assert.equal(refused.statusCode, 400, refused.body.slice(0, 200));
  assert.equal((await post(page(MAX_PAGE_BYTES - 2_500_000))).statusCode, 200);
});

test('an addition suggested before the page grew cannot be accepted once both are too large together, and the page stays as it is', async () => {
  const page = await createPage(app, ann, 'P', { visibility: 'workspace' });
  const bot = await call('POST', `/workspaces/${ann.workspaceId}/connections`, ann.token, { name: 'hook', kind: 'n8n', level: 'suggest' });
  const payload = JSON.stringify({ action: 'append', pageId: page, document: paragraph('one line more') });
  const time = String(Math.floor(Date.now() / 1000));
  const headers = {
    'content-type': 'application/json',
    'x-jotbury-signature': signWebhookPayload(bot.signingSecret, time, payload),
    'x-jotbury-timestamp': time,
    'x-jotbury-delivery': randomUUID(),
  };
  const proposed = await app.inject({ method: 'POST', url: `/hooks/${bot.id}`, headers, payload });
  assert.equal(proposed.statusCode, 202, proposed.body);
  const { id } = JSON.parse(proposed.body).suggestion;
  await writeDoc(app, ann, page, largest);
  const accepted = await app.inject({ method: 'POST', url: `/suggestions/${id}/accept`, headers: auth(ann.token) });
  assert.equal(accepted.statusCode, 400, accepted.body.slice(0, 200));
  assert.ok(isDeepStrictEqual(JSON.parse(await storedDoc(page)), largest), 'unchanged');
  assert.equal((await superC.query('SELECT status FROM page_suggestions WHERE id = $1', [id])).rows[0].status, 'pending');
});

test('a block cannot be turned into a page that live editing could not open', async () => {
  const page = await createPage(app, ann, 'P');
  const block = await call('POST', '/blocks', ann.token, { pageId: page, type: 'paragraph', content: JSON.stringify(tooLarge) });
  const res = await app.inject({ method: 'PATCH', url: `/blocks/${block.id}`, headers: auth(ann.token), payload: { type: 'doc' } });
  assert.equal(res.statusCode, 400);
});

const medium = paragraph('é'.repeat(600_000)) as Doc; // 1.2 MB: over what other routes take
const small = paragraph('few words') as Doc;

/** Sends over a real connection that is kept open, as a browser does; the last byte only when `finish` is called. */
function upload(target: Target, body: string, chunked = false) {
  const agent = new http.Agent({ keepAlive: true });
  const bytes = Buffer.from(body);
  const req = http.request({
    agent,
    port,
    host: '127.0.0.1',
    method: target.method,
    path: target.url,
    headers: { 'content-type': 'application/json', ...(chunked ? {} : { 'content-length': bytes.length }), ...(target.token ? auth(target.token) : {}) },
  });
  const answer = new Promise<{ status: number; body: string; retryAfter?: string }>((resolve, reject) => {
    req.on('error', reject).on('response', (res) => {
      let text = '';
      res.on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode!, body: text, retryAfter: res.headers['retry-after'] }));
    });
  }).finally(() => agent.destroy());
  answer.catch(() => {}); // a test that breaks the connection does not look at it
  const sentAlmostAll = new Promise<void>((resolve) => req.write(bytes.subarray(0, -1), () => resolve()));
  return { answer, sentAlmostAll, abort: () => req.destroy(), finish: () => (req.end(bytes.subarray(-1)), answer) };
}

const json = (target: Target, doc: Doc): string => JSON.stringify(target.body(doc));

test('one large page at a time for each person: the next is asked to come again, and gets that answer while still sending', async () => {
  const [first, second, others] = [await editing(ann), await editing(ann), await editing(gus)];
  const running = upload(first, json(first, medium));
  await running.sentAlmostAll;
  await new Promise((r) => setTimeout(r, 200)); // it has arrived
  for (let i = 0; i < 5; i++) {
    const refused = await upload(second, json(second, largest)).finish();
    assert.deepEqual([refused.status, refused.retryAfter, refused.body], [429, '2', '{"error":"one large page at a time; try again in a moment"}']);
  }
  assert.equal((await upload(second, json(second, small)).finish()).status, 200, 'a small one is not held up');
  assert.equal((await upload(others, json(others, medium)).finish()).status, 200, 'nor is somebody else');
  assert.equal((await running.finish()).status, 200);
  assert.equal((await upload(second, json(second, medium)).finish()).status, 200, 'its turn now');
});

test('whoever breaks off while sending does not keep the turn', async () => {
  const target = await editing(ann);
  const broken = upload(target, json(target, medium));
  await broken.sentAlmostAll;
  await new Promise((r) => setTimeout(r, 200));
  errors.length = 0;
  broken.abort();
  await until('the request has ended', async () => errors.includes('aborted'));
  await until('the turn is free', async () => (await upload(target, json(target, medium)).finish()).status === 200);
});

test('a page that arrives without its length announced has the same limits', async () => {
  const [first, second] = [await editing(ann), await editing(ann)];
  assert.equal((await upload(first, json(first, medium), true).finish()).status, 200);
  const running = upload(first, json(first, medium), true);
  await running.sentAlmostAll;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await upload(second, json(second, medium), true).finish()).status, 429);
  assert.equal((await running.finish()).status, 200);
});

test('a refused page that never ends is cut off at the limit', async () => {
  const [first, second] = [await editing(ann), await editing(ann)];
  const running = upload(first, json(first, medium));
  await running.sentAlmostAll;
  await new Promise((r) => setTimeout(r, 200));
  const endless = upload(second, 'x'.repeat(DOCUMENT_BODY_LIMIT + 2), true); // its end is never sent
  assert.equal((await endless.answer).status, 429);
  assert.equal((await running.finish()).status, 200);
});

test('programs get the refusal in the shape of the v1 routes', async () => {
  const target = await routes['PUT /v1/pages/:id/content']();
  const running = upload(target, json(target, medium));
  await running.sentAlmostAll;
  await new Promise((r) => setTimeout(r, 200));
  const refused = await upload(target, json(target, medium)).finish();
  assert.equal(refused.status, 429);
  assert.equal(JSON.parse(refused.body).error.code, 'rate_limited');
  assert.equal((await running.finish()).status, 200);
});

test('through a public link a large page counts as a request, and whoever has used up their requests is told so first', async () => {
  const limited = buildApp({ rateLimitMax: 300 }); // with the request limits on, as in production
  try {
    const target = await routes['POST /share/:token/blocks']();
    const save = (doc: Doc) =>
      limited.inject({ method: 'POST', url: `/api${target.url}`, headers: { 'cf-connecting-ip': '203.0.113.77' }, payload: target.body(doc) });
    const first = await save(medium);
    assert.deepEqual([first.statusCode, first.headers['x-ratelimit-limit'], first.headers['x-ratelimit-remaining']], [200, '30', '29']);
    for (let i = 28; i >= 0; i--) assert.equal((await save(small)).headers['x-ratelimit-remaining'], String(i));
    const refused = await save(medium);
    assert.equal(refused.statusCode, 429);
    assert.match(refused.body, /Rate limit exceeded/);
  } finally {
    await limited.close();
  }
});

test('through a public link, one large page in 10 seconds; small ones as ever', async (t) => {
  // The ten seconds are over when the test says so.
  const pauses: Array<() => void> = [];
  const { setTimeout: start } = globalThis;
  const timer = (run: () => void, ms?: number, ...rest: never[]) => (ms === 10_000 ? (pauses.push(run), start(() => undefined, 0)) : start(run, ms, ...rest));
  t.mock.method(globalThis, 'setTimeout', timer as typeof setTimeout);
  const target = await routes['POST /share/:token/blocks']();
  assert.equal((await upload(target, json(target, medium)).finish()).status, 200);
  const refused = await upload(target, json(target, medium)).finish();
  assert.deepEqual([refused.status, refused.retryAfter], [429, '10']);
  assert.equal((await upload(target, json(target, small)).finish()).status, 200);
  const other = await routes['POST /share/:token/blocks']();
  assert.equal((await upload(other, json(other, medium)).finish()).status, 200, 'another link');
  assert.equal((await upload(target, json(target, medium)).finish()).status, 429, 'not yet');
  assert.equal(pauses.length, 2, 'one for each link');
  for (const isOver of pauses) isOver();
  assert.equal((await upload(target, json(target, medium)).finish()).status, 200);
});

for (const [where, parsed, body] of [
  ['beside the page', 0, `{"content":"{}","props":{"x":[${'{},'.repeat(1_000_000)}0]}}`],
  ['in the page', 1, JSON.stringify({ content: `{"type":"doc","content":[${'{},'.repeat(1_000_000)}{}]}` })], // the request; not the page
] as const) {
  test(`more brackets than a page can have ${where} are refused before they are parsed`, async (t) => {
    const target = await editing(ann);
    const { mock } = t.mock.method(JSON, 'parse');
    const res = await upload(target, body).finish();
    mock.restore();
    assert.equal(res.status, 400);
    assert.match(res.body, /too deeply nested or too large/);
    assert.equal(mock.calls.filter(({ arguments: [text] }) => String(text).length > BODY_LIMIT).length, parsed);
  });
}

test('what counts as a part of JSON: brackets and commas outside texts, however the bytes are cut', () => {
  const parts = MAX_JSON_PARTS;
  const over = (...pieces: string[]) => {
    const count = partsCounter();
    return pieces.map((piece) => count(Buffer.from(piece)));
  };
  assert.deepEqual(over(','.repeat(parts)), [false]);
  assert.deepEqual(over(','.repeat(parts), ' ]}: 1 ', '['), [false, false, true]);
  assert.deepEqual(over('['.repeat(parts), '{'), [false, true]);
  assert.deepEqual(over(','.repeat(parts), '"[{,\\', '",{[', '\\\\"', ' '), [false, false, false, false, false]);
  assert.deepEqual(over(','.repeat(parts), '"\\\\"', ','), [false, false, true]);
});

const has = (target: Target, text: string): Promise<boolean> => target.stored().then((doc) => doc.includes(text), () => false);

for (const [name, open] of Object.entries(routes)) {
  for (const [size, letters] of [['1 KB', 900], ['72 KB', 72_000]] as const) {
    test(`${name}: ${size} is stored although its sender was gone before the database said who it was`, async () => {
      for (const how of ['end', 'reset'] as const) {
        const target = await open();
        const text = `${how} ${'x'.repeat(letters)}`;
        await withoutAnswers(superC, () => sendAndLeave(limited.server, whole(target, json(target, paragraph(text) as Doc)), how));
        await until(`${how}: it is stored`, () => has(target, text));
      }
    });
  }

  test(`${name}: nothing small is stored for a caller who is not known`, async () => {
    const target = await open();
    const before = await target.stored().catch(() => null);
    const send = async (url: string, token: string | null) =>
      (await upload({ ...target, url, token }, json(target, paragraph('not mine') as Doc)).finish()).status;
    if (target.token === null) {
      const viewer = await call('POST', `/pages/${await createPage(app, ann, 'P')}/share`, ann.token, { permission: 'view' });
      assert.equal(await send(`/share/${viewer.token}/blocks`, null), 403);
      assert.equal(await send('/share/unknown/blocks', null), 404);
      await superC.query('DELETE FROM page_shares WHERE token = $1', [target.url.split('/')[2]]);
      assert.equal(await send(target.url, null), 404);
    } else {
      assert.equal(await send(target.url, null), 401);
      assert.equal(await send(target.url, `${target.token}x`), 401);
      assert.equal(await send(target.url, await ended(target.token)), 401);
    }
    assert.ok((await target.stored().catch(() => null)) === before, 'as it was');
  });
}

test('nothing is counted for a public link that does not exist or only shows the page, not even until the database has said so', async () => {
  const target = await routes['POST /share/:token/blocks']();
  const viewer = await call('POST', `/pages/${await createPage(app, ann, 'P')}/share`, ann.token, { permission: 'view' });
  const waiting = async () =>
    (await superC.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'page_shares'::regclass`)).rows.length > 0;
  for (const [url, status, counted] of [['/share/unknown/blocks', 404, 0], [`/share/${viewer.token}/blocks`, 403, 0], [target.url, 200, 1]] as const) {
    const before = linksCounted();
    let answer!: Promise<{ status: number }>;
    await withoutAnswers(superC, async () => {
      answer = upload({ ...target, url }, json(target, small)).finish();
      await until('the server asks about the link', waiting);
      assert.equal(linksCounted(), before, url);
    });
    assert.equal((await answer).status, status);
    assert.equal(linksCounted(), before + counted, url);
  }
});

test('a body whose length is not announced, or with two lengths, does not get around the question who sends it', async () => {
  const [mine, link] = [await editing(ann), await routes['POST /share/:token/blocks']()];
  const before = await mine.stored();
  /** The status of the answer to the first bytes of a request that never ends. */
  const answered = (bytes: string) =>
    new Promise<number>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(bytes));
      const give = setTimeout(() => (socket.destroy(), reject(new Error('no answer: the server waits for the body'))), 3000);
      socket.on('error', reject).once('data', (answer) => {
        clearTimeout(give);
        socket.destroy();
        resolve(Number(/^HTTP\/1.1 (\d+)/.exec(answer.toString())![1]));
      });
    });
  const chunk = '1\r\n{\r\n';
  for (const [target, status] of [[{ ...mine, token: null }, 401], [{ ...mine, token: await ended(ann.token) }, 401], [{ ...link, url: '/share/unknown/blocks' }, 404]] as const) {
    assert.equal(await answered(head(target, 'transfer-encoding: chunked') + chunk), status, 'chunked');
    assert.equal(await answered(head(target)), status, 'no length');
    for (const both of [['content-length: 5', 'transfer-encoding: chunked'], ['transfer-encoding: chunked', 'content-length: 5']]) {
      assert.equal(await answered(head(target, ...both) + chunk), 400, 'both');
    }
    for (const length of ['', '-1', '+5', '1e3', '0x10', '5, 5']) assert.equal(await answered(head(target, `content-length: ${length}`) + '{}'), 400, `length "${length}"`);
    // More than was announced is the next request, and none that anybody could read: 400 when that is noticed first.
    assert.ok([400, status].includes(await answered(head(target, 'content-length: 2') + json(mine, small))), 'more than announced');
  }
  const words = json(mine, small);
  await sendAndLeave(app.server, head(mine, `content-length: ${words.length + 1}`) + words, 'end');
  assert.equal((await upload(await editing(ann), words).finish()).status, 200, 'the next one');
  assert.ok((await mine.stored()) === before, 'as it was');
});

test('up to 1 MB a page needs no turn, and with one byte more it does', async () => {
  const [running, target] = [await editing(ann), await editing(ann)];
  const exactly = (bytes: number) => {
    const empty = Buffer.byteLength(json(target, paragraph('') as Doc));
    return json(target, paragraph('x'.repeat(bytes - empty)) as Doc);
  };
  let arrived = () => 0;
  app.server.once('connection', (socket) => (arrived = () => socket.bytesRead));
  const large = upload(running, json(running, medium));
  await until('it has its turn', () => arrived() > BODY_LIMIT + 1_000);
  assert.equal((await upload(target, exactly(BODY_LIMIT + 1)).finish()).status, 429);
  for (const chunked of [false, true]) assert.equal((await upload(target, exactly(BODY_LIMIT), chunked).finish()).status, 200);
  assert.equal((await large.finish()).status, 200);
});
