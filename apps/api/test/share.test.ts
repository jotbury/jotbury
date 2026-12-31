// Jotbury — public page sharing (TDD). Exercises the authenticated share-management
// routes and the public /share/<token> endpoint through the real app, proving:
//   - a valid token opens exactly the shared page (no auth);
//   - an invalid token 404s;
//   - a view-only share rejects public edits (403);
//   - an edit share allows public edits;
//   - the public token can never reach any OTHER page (no cross-page leak);
//   - revoking the share kills the link (404);
//   - a member who cannot see a page cannot share it (404).
//
// Uses unique data (no TRUNCATE) so it coexists with the other test files.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appUserPrisma } from '../src/db.ts';

const EMAIL = 'share-owner@jotbury.local';
const PASSWORD = 'correct-horse-battery-staple';
const OTHER_EMAIL = 'share-other@jotbury.local';

let app: Awaited<ReturnType<typeof buildApp>>;
let ownerToken = '';
let pageId = '';
let otherPageId = '';
let shareToken = '';

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

before(async () => {
  app = buildApp();
  await app.ready();

  // Owner: register + login.
  await app.inject({ method: 'POST', url: '/auth/register', payload: { email: EMAIL, password: PASSWORD, name: 'Share Owner' } });
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: EMAIL, password: PASSWORD } });
  assert.equal(login.statusCode, 200, `login failed: ${login.body}`);
  ownerToken = (JSON.parse(login.body) as { accessToken: string }).accessToken;

  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(ownerToken) });
  const wsId = (JSON.parse(ws.body) as { id: string }[])[0].id;

  const pg = await app.inject({ method: 'POST', url: '/pages', headers: auth(ownerToken), payload: { workspaceId: wsId, title: 'Shared page' } });
  assert.ok(pg.statusCode === 200 || pg.statusCode === 201, `page create failed: ${pg.body}`);
  pageId = (JSON.parse(pg.body) as { id: string }).id;

  const blk = await app.inject({ method: 'POST', url: '/blocks', headers: auth(ownerToken), payload: { pageId, type: 'text', content: 'Hello shared world' } });
  assert.ok(blk.statusCode === 200 || blk.statusCode === 201, `block create failed: ${blk.body}`);

  const pg2 = await app.inject({ method: 'POST', url: '/pages', headers: auth(ownerToken), payload: { workspaceId: wsId, title: 'Secret other page' } });
  otherPageId = (JSON.parse(pg2.body) as { id: string }).id;
});

after(async () => {
  await app?.close();
});

test('owner creates a share link for a page (view by default)', async () => {
  const res = await app.inject({ method: 'POST', url: `/pages/${pageId}/share`, headers: auth(ownerToken), payload: {} });
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as { shared: boolean; token: string; permission: string; url: string };
  assert.equal(body.shared, true);
  assert.equal(body.permission, 'view');
  assert.ok(body.token.length >= 20, 'token must be high-entropy');
  assert.ok(body.url.startsWith('/p/'));
  shareToken = body.token;
});

test('a valid token opens exactly the shared page, with no auth', async () => {
  const res = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as { permission: string; page: { id: string; title: string }; blocks: { content: string | null }[] };
  assert.equal(body.permission, 'view');
  assert.equal(body.page.id, pageId);
  assert.equal(body.page.title, 'Shared page');
  assert.ok(body.blocks.some((b) => b.content === 'Hello shared world'), 'block content must be present');
});

test('an invalid token 404s', async () => {
  const res = await app.inject({ method: 'GET', url: '/share/definitely-not-a-real-token' });
  assert.equal(res.statusCode, 404);
});

test('the public token never resolves to any other page (no leak)', async () => {
  const res = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  const body = JSON.parse(res.body) as { page: { id: string } };
  assert.notEqual(body.page.id, otherPageId, 'the share token must not yield the other page');
});

test('a view-only share rejects public edits (403)', async () => {
  const res = await app.inject({
    method: 'POST', url: `/share/${shareToken}/blocks`,
    payload: { blockId: 'sneaky-block', position: 'W', type: 'text', content: 'sneaky' },
  });
  assert.equal(res.statusCode, 403, res.body);
});

test('an edit share allows public edits, and they persist', async () => {
  const flip = await app.inject({ method: 'POST', url: `/pages/${pageId}/share`, headers: auth(ownerToken), payload: { permission: 'edit' } });
  assert.equal(flip.statusCode, 200, flip.body);
  shareToken = (JSON.parse(flip.body) as { token: string }).token;

  const res = await app.inject({
    method: 'POST', url: `/share/${shareToken}/blocks`,
    // The page has no document yet: a link may write the first one, and nothing else (share-limits.test.ts).
    payload: { blockId: randomUUID(), position: 'W', type: 'doc', content: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Added by a visitor"}]}]}' },
  });
  assert.equal(res.statusCode, 200, res.body);

  const page = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  const body = JSON.parse(page.body) as { permission: string; blocks: { content: string | null }[] };
  assert.equal(body.permission, 'edit', 'the public endpoint must report the edit permission');
  assert.ok(body.blocks.some((b) => b.content?.includes('Added by a visitor')), 'what the visitor wrote must be visible');
});

test('a deeply nested document on the anonymous share write is refused with 400', async () => {
  const open = '{"type":"blockquote","content":[';
  const leaf = '{"type":"paragraph","content":[{"type":"text","text":"x"}]}';
  const deep = '{"type":"doc","content":[' + open.repeat(5000) + leaf + ']}'.repeat(5000) + ']}';
  const res = await app.inject({
    method: 'POST', url: `/share/${shareToken}/blocks`,
    payload: { blockId: randomUUID(), position: 'W', type: 'doc', content: deep },
  });
  assert.equal(res.statusCode, 400, res.body);
});

test('any other database failure on the anonymous share write is not passed off as an invalid or read-only share (500)', async () => {
  // Only the share functions' own codes (42501, P0002, 22023) are mapped; anything else (here a connection failure,
  // which carries no Postgres code) propagates as a server error instead of a misleading 404/403/400.
  const m = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error("Can't reach database server at `127.0.0.1:5432`");
  });
  try {
    for (const res of [
      await app.inject({ method: 'POST', url: `/share/${shareToken}/blocks`, payload: { blockId: randomUUID(), position: 'W', type: 'text', content: 'x' } }),
      await app.inject({ method: 'DELETE', url: `/share/${shareToken}/blocks/${randomUUID()}` }),
    ]) {
      assert.equal(res.statusCode, 500, res.body);
    }
    assert.equal(m.mock.callCount(), 2);
  } finally {
    m.mock.restore();
  }
});

test('public edit on an invalid token 404s', async () => {
  const res = await app.inject({
    method: 'POST', url: '/share/not-a-real-token/blocks',
    payload: { blockId: 'x', position: 'W', type: 'text', content: 'x' },
  });
  assert.equal(res.statusCode, 404);
});

test('revoking the share kills the link (404)', async () => {
  const res = await app.inject({ method: 'DELETE', url: `/pages/${pageId}/share`, headers: auth(ownerToken) });
  assert.equal(res.statusCode, 200, res.body);
  const pub = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(pub.statusCode, 404);
});

test('a member who cannot see a page cannot share it (404)', async () => {
  // A second user in their OWN workspace cannot share the owner's page.
  await app.inject({ method: 'POST', url: '/auth/register', payload: { email: OTHER_EMAIL, password: PASSWORD, name: 'Other' } });
  const login2 = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: OTHER_EMAIL, password: PASSWORD } });
  const otherToken = (JSON.parse(login2.body) as { accessToken: string }).accessToken;

  const res = await app.inject({ method: 'POST', url: `/pages/${pageId}/share`, headers: auth(otherToken), payload: {} });
  assert.equal(res.statusCode, 404, `cross-workspace share must 404: ${res.body}`);
});

test('a visitor cannot overwrite a block on ANOTHER page via a colliding block id', async () => {
  // Put a known block on the OTHER (unshared) page.
  const vb = await app.inject({ method: 'POST', url: '/blocks', headers: auth(ownerToken), payload: { pageId: otherPageId, type: 'text', content: 'original victim content' } });
  assert.ok(vb.statusCode === 200 || vb.statusCode === 201, `victim block create: ${vb.body}`);
  const victimId = (JSON.parse(vb.body) as { id: string }).id;

  // Reshare the main page as edit (an earlier test revoked it).
  const reshare = await app.inject({ method: 'POST', url: `/pages/${pageId}/share`, headers: auth(ownerToken), payload: { permission: 'edit' } });
  assert.equal(reshare.statusCode, 200, reshare.body);
  const token = (JSON.parse(reshare.body) as { token: string }).token;

  // A visitor tries to write a block whose id collides with the victim's block.
  const evil = await app.inject({
    method: 'POST', url: `/share/${token}/blocks`,
    payload: { blockId: victimId, position: 'Z', type: 'text', content: 'CORRUPTED by visitor' },
  });
  // Pen test L4: a colliding id is answered exactly like an unknown id (refused: a link adds nothing to the page), so
  // the share link reveals nothing about the other page and never touches its row.
  const unknown = await app.inject({
    method: 'POST', url: `/share/${token}/blocks`,
    payload: { blockId: randomUUID(), position: 'Z', type: 'text', content: 'CORRUPTED by visitor' },
  });
  const shown = JSON.parse((await app.inject({ method: 'GET', url: `/share/${token}` })).body) as { blocks: { id: string; type: string; position: string; version: number }[] };
  const own = shown.blocks.find((b) => b.type === 'doc')!;
  assert.deepEqual([evil.statusCode, JSON.parse(evil.body)], [409, { error: 'conflict', stored: { id: own.id, position: own.position, version: own.version } }]);
  assert.deepEqual([unknown.statusCode, unknown.body], [evil.statusCode, evil.body]);

  // The victim's block on the other page is UNCHANGED.
  const blocksB = await app.inject({ method: 'GET', url: `/pages/${otherPageId}/blocks`, headers: auth(ownerToken) });
  const list = JSON.parse(blocksB.body) as { id: string; content: string | null }[];
  const victim = list.find((b) => b.id === victimId);
  assert.ok(victim, 'the victim block must still exist');
  assert.equal(victim.content, 'original victim content', 'the victim block must NOT be corrupted by the visitor');
});

test('DELETE /pages/:id/share with content-type: application/json and empty body succeeds', async () => {
  const create = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(ownerToken),
    payload: { permission: 'view' },
  });
  assert.equal(create.statusCode, 200, create.body);
  const { token } = JSON.parse(create.body) as { token: string };

  const del = await app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/share`,
    headers: { ...auth(ownerToken), 'content-type': 'application/json' },
  });
  assert.equal(del.statusCode, 200, del.body);
  assert.deepEqual(JSON.parse(del.body), { ok: true });

  const pub = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(pub.statusCode, 404);
});

test('anonymous share write sanitises hostile image layout attrs identically to authenticated write', async () => {
  const reshare = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(ownerToken),
    payload: { permission: 'edit' },
  });
  assert.equal(reshare.statusCode, 200, reshare.body);
  const { token } = JSON.parse(reshare.body) as { token: string };

  const id1 = randomUUID();
  const id2 = randomUUID();
  const id3 = randomUUID();
  const before = JSON.parse((await app.inject({ method: 'GET', url: `/share/${token}` })).body) as { blocks: { id: string; type: string }[] };
  const blockId = before.blocks.find((b) => b.type === 'doc')!.id;
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'image',
        attrs: {
          imageId: id1,
          alt: 'a',
          width: 55.6,
          layout: 'wrap-left',
          style: 'position:fixed',
          src: 'http://evil',
          class: 'x',
        },
      },
      {
        type: 'image',
        attrs: { imageId: id2, alt: 'h1', width: '50px; x', layout: 'float:left' },
      },
      {
        type: 'image',
        attrs: { imageId: id3, alt: 'h2', width: -5, layout: 'float:left' },
      },
    ],
  };

  const write = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: { blockId, position: 'Y', type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(write.statusCode, 200, write.body);

  const page = await app.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(page.statusCode, 200, page.body);
  const body = JSON.parse(page.body) as { blocks: { id: string; content: string | null }[] };
  const stored = body.blocks.find((b) => b.id === blockId)?.content;
  assert.ok(stored, 'shared doc block must be present');
  const parsed = JSON.parse(stored) as { content: Array<{ type: string; attrs?: Record<string, unknown> }> };

  assert.deepStrictEqual(parsed.content[0].attrs, { imageId: id1, alt: 'a', width: 56, layout: 'wrap-left' });
  assert.deepStrictEqual(parsed.content[1].attrs, { imageId: id2, alt: 'h1', width: 100, layout: 'center' });
  assert.deepStrictEqual(parsed.content[2].attrs, { imageId: id3, alt: 'h2', width: 10, layout: 'center' });
});

// Pen test 2026-12-21 F3: the shared sanitiser now says WHY it refused (a size limit or content), for collab. The
// anonymous share write keeps its exact accept/reject results at every limit's boundary.
test('F3: the anonymous share write keeps its results at the depth, node-count and text-length boundaries', async () => {
  const open = '{"type":"blockquote","content":[';
  const leaf = '{"type":"paragraph","content":[{"type":"text","text":"x"}]}';
  const nested = (depth: number) => '{"type":"doc","content":[' + open.repeat(depth) + leaf + ']}'.repeat(depth) + ']}';
  const flat = (n: number) => '{"type":"doc","content":[' + Array.from({ length: n }, () => '{}').join(',') + ']}';
  // A fresh page and edit link per write (earlier tests in this file revoke theirs; a page keeps its first doc block).
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(ownerToken) })).body) as { id: string }[];
  const write = async (content: string) => {
    const pg = await app.inject({ method: 'POST', url: '/pages', headers: auth(ownerToken), payload: { workspaceId: ws[0].id, title: 'F3 limits' } });
    const sh = await app.inject({ method: 'POST', url: `/pages/${(JSON.parse(pg.body) as { id: string }).id}/share`, headers: auth(ownerToken), payload: { permission: 'edit' } });
    assert.equal(sh.statusCode, 200, sh.body);
    const token = (JSON.parse(sh.body) as { token: string }).token;
    const res = await app.inject({ method: 'POST', url: `/share/${token}/blocks`, payload: { blockId: randomUUID(), position: 'W', type: 'doc', content } });
    const stored = async () =>
      JSON.parse((JSON.parse((await app.inject({ method: 'GET', url: `/share/${token}` })).body) as { blocks: Array<{ content: string }> }).blocks[0].content) as {
        content: Array<{ type: string; content?: Array<{ text: string }> }>;
      };
    return { res, stored };
  };
  assert.equal((await write(nested(20))).res.statusCode, 200, 'ordinary nesting');
  const deep = (await write(nested(63))).res;
  assert.equal(deep.statusCode, 400, deep.body);
  assert.deepEqual(JSON.parse(deep.body), { error: 'document too deeply nested or too large' });
  assert.equal((await write(flat(49_999))).res.statusCode, 200, 'the most nodes accepted');
  assert.equal((await write(flat(50_000))).res.statusCode, 400);
  const long = await write(JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'y'.repeat(200_001) }] }] }));
  assert.equal(long.res.statusCode, 200, 'over-long text is cut, as before');
  assert.equal((await long.stored()).content[0].content![0].text.length, 200_000);
  const script = await write('{"type":"doc","content":[{"type":"script"},{"type":"paragraph"}]}');
  assert.equal(script.res.statusCode, 200, 'forbidden nodes are dropped, as before');
  assert.deepEqual((await script.stored()).content, [{ type: 'paragraph' }]);
});
