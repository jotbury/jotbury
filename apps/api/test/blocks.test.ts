import test from 'node:test';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function setup(name: string): Promise<{ app: App; token: string; workspaceId: string; pageId: string }> {
  const app = buildApp();
  const email = `bl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name } });
  assert.equal(reg.statusCode, 200);
  const { accessToken } = JSON.parse(reg.body);
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) })).body);
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(accessToken),
    payload: { workspaceId: ws[0].id, title: 'Doc' },
  });
  const page = JSON.parse(pageRes.body);
  return { app, token: accessToken, workspaceId: ws[0].id, pageId: page.id };
}

/** Stores `content` as the document of a new page: a page takes one document only. */
async function postDoc(app: App, token: string, workspaceId: string, content: string) {
  const page = await app.inject({ method: 'POST', url: '/pages', headers: auth(token), payload: { workspaceId, title: 'Doc' } });
  assert.equal(page.statusCode, 200, page.body);
  return app.inject({ method: 'POST', url: '/blocks', headers: auth(token), payload: { pageId: JSON.parse(page.body).id, type: 'doc', content } });
}

test('block CRUD: create, list (ordered), update, delete', async () => {
  const { app, token, pageId } = await setup('Block User');

  const c1 = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'paragraph', content: 'First line' },
  });
  assert.equal(c1.statusCode, 200);
  const b1 = JSON.parse(c1.body);
  assert.ok(b1.id && b1.position);
  assert.equal(b1.version, 1, 'newly created block starts at version 1');

  const c2 = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'heading', content: 'A heading' },
  });
  assert.equal(c2.statusCode, 200);

  const l = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(token) });
  assert.equal(l.statusCode, 200);
  const blocks = JSON.parse(l.body);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].content, 'First line', 'blocks come back in order');
  assert.equal(blocks[0].version, 1, 'listed blocks include version');
  assert.equal(blocks[1].type, 'heading');

  const u = await app.inject({
    method: 'PATCH',
    url: `/blocks/${b1.id}`,
    headers: auth(token),
    payload: { content: 'Edited line' },
  });
  assert.equal(u.statusCode, 200);
  const updated = JSON.parse(u.body);
  assert.equal(updated.content, 'Edited line');
  assert.equal(updated.version, 2, 'update increments version');

  const d = await app.inject({ method: 'DELETE', url: `/blocks/${b1.id}`, headers: auth(token) });
  assert.equal(d.statusCode, 200);
  const l2 = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(token) });
  assert.equal(JSON.parse(l2.body).length, 1, 'soft-deleted block is hidden');
  await app.close();
});

test('cross-tenant isolation: blocks in another workspace are invisible', async () => {
  const a = await setup('User A');
  const b = await setup('User B');

  const c = await a.app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(a.token),
    payload: { pageId: a.pageId, type: 'paragraph', content: 'A secret block' },
  });
  const block = JSON.parse(c.body);

  // B cannot list A's page blocks.
  const l = await b.app.inject({ method: 'GET', url: `/pages/${a.pageId}/blocks`, headers: auth(b.token) });
  assert.equal(l.statusCode, 404, 'B cannot read A page blocks');

  // B cannot update A's block.
  const u = await b.app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(b.token),
    payload: { content: 'hacked' },
  });
  assert.equal(u.statusCode, 404, 'B cannot update A block');

  // A's block is intact.
  const la = await a.app.inject({ method: 'GET', url: `/pages/${a.pageId}/blocks`, headers: auth(a.token) });
  assert.equal(JSON.parse(la.body)[0].content, 'A secret block', 'A block unchanged');

  await a.app.close();
  await b.app.close();
});

test('creating a block on a page you do not own is rejected', async () => {
  const a = await setup('Owner');
  const b = await setup('Intruder');
  const res = await b.app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(b.token),
    payload: { pageId: a.pageId, type: 'paragraph', content: 'intrusion' },
  });
  assert.equal(res.statusCode, 404, 'foreign page -> 404');
  await a.app.close();
  await b.app.close();
});

test('DELETE /blocks/:id with content-type: application/json and empty body succeeds', async () => {
  const { app, token, pageId } = await setup('Delete Block Header');
  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'paragraph', content: 'Bye' },
  });
  assert.equal(c.statusCode, 200);
  const block = JSON.parse(c.body) as { id: string };

  const d = await app.inject({
    method: 'DELETE',
    url: `/blocks/${block.id}`,
    headers: { ...auth(token), 'content-type': 'application/json' },
  });
  assert.equal(d.statusCode, 200);
  assert.deepEqual(JSON.parse(d.body), { ok: true });

  const l = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(token) });
  assert.equal(l.statusCode, 200);
  assert.equal(JSON.parse(l.body).length, 0, 'deleted block is gone');
  await app.close();
});

test('image layout attrs: authenticated write preserves valid layout, clamps/defaults hostile values, and sanitises nested images', async () => {
  const { app, token, pageId } = await setup('Image Layout User');
  const id1 = randomUUID();
  const id2 = randomUUID();
  const id3 = randomUUID();
  const id4 = randomUUID();
  const id5 = randomUUID();
  const idNested = randomUUID();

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
        attrs: { imageId: id3, alt: 'h2', width: 100000, layout: 'float:left' },
      },
      {
        type: 'image',
        attrs: { imageId: id4, alt: 'h3', width: -5, layout: 'float:left' },
      },
      {
        type: 'image',
        attrs: { imageId: id5, alt: 'defaults' },
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'image',
                attrs: {
                  imageId: idNested,
                  alt: 'nested',
                  width: 42.2,
                  layout: 'right',
                  style: 'color:red',
                  src: 'data:text/html,evil',
                },
              },
            ],
          },
        ],
      },
    ],
  };

  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(c.statusCode, 200);
  const created = JSON.parse(c.body) as { id: string };

  const l = await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(token) });
  assert.equal(l.statusCode, 200);
  const blocks = JSON.parse(l.body) as { id: string; content: string | null }[];
  const stored = blocks.find((b) => b.id === created.id)?.content;
  assert.ok(stored);
  const parsed = JSON.parse(stored) as {
    content: Array<{ type: string; attrs?: Record<string, unknown>; content?: Array<{ content: Array<{ type: string; attrs?: Record<string, unknown> }> }> }>;
  };

  assert.deepStrictEqual(parsed.content[0].attrs, { imageId: id1, alt: 'a', width: 56, layout: 'wrap-left' });
  assert.deepStrictEqual(parsed.content[1].attrs, { imageId: id2, alt: 'h1', width: 100, layout: 'center' });
  assert.deepStrictEqual(parsed.content[2].attrs, { imageId: id3, alt: 'h2', width: 100, layout: 'center' });
  assert.deepStrictEqual(parsed.content[3].attrs, { imageId: id4, alt: 'h3', width: 10, layout: 'center' });
  assert.deepStrictEqual(parsed.content[4].attrs, { imageId: id5, alt: 'defaults', width: 100, layout: 'center' });
  assert.deepStrictEqual(parsed.content[5].content?.[0].content[0].attrs, {
    imageId: idNested,
    alt: 'nested',
    width: 42,
    layout: 'right',
  });

  await app.close();
});

const HOSTILE_IMG = (id: string) => ({
  type: 'doc',
  content: [{ type: 'image', attrs: { imageId: id, alt: 'x', width: 5000, layout: 'float:left', style: 'position:fixed', src: 'http://evil.example/x.png' } }],
});

test('a type-only PATCH to "doc" sanitises the content the block already holds (no bypass)', async () => {
  const { app, token, pageId } = await setup('Promote User');
  const id = randomUUID();
  const c = await app.inject({
    method: 'POST', url: '/blocks', headers: auth(token),
    payload: { pageId, type: 'paragraph', content: JSON.stringify(HOSTILE_IMG(id)) },
  });
  assert.equal(c.statusCode, 200, c.body);
  const created = JSON.parse(c.body) as { id: string; content: string };
  assert.ok(created.content.includes('evil.example'), 'a non-doc block is stored as sent (precondition)');

  const p = await app.inject({ method: 'PATCH', url: `/blocks/${created.id}`, headers: auth(token), payload: { type: 'doc' } });
  assert.equal(p.statusCode, 200, p.body);
  const stored = JSON.parse((JSON.parse(p.body) as { content: string }).content) as { content: Array<{ attrs: Record<string, unknown> }> };
  assert.deepStrictEqual(stored.content[0].attrs, { imageId: id, alt: 'x', width: 100, layout: 'center' });
  await app.close();
});

test('a block is not turned into a second document: a page shows its first one only', async () => {
  const { app, token, pageId } = await setup('One Document User');
  const call = async (method: 'POST' | 'PATCH' | 'DELETE' | 'GET', url: string, payload?: object) => {
    const res = await app.inject({ method, url, headers: auth(token), ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
  const doc = (text: string) => JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const made = async (type: string, content: string) => (await call('POST', '/blocks', { pageId, type, content })).body as { id: string; version: number };
  const documents = async () => ((await call('GET', `/pages/${pageId}/blocks`)).body as Array<{ id: string; type: string }>).filter((b) => b.type === 'doc').map((b) => b.id);
  const lines = [await made('paragraph', doc('one')), await made('paragraph', doc('two')), await made('paragraph', doc('three'))];

  // Nobody has written the page yet: one of them becomes its document, whoever comes first. The same one twice is no conflict.
  const both = await Promise.all(lines.slice(0, 2).map((b) => call('PATCH', `/blocks/${b.id}`, { type: 'doc' })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const first = both.find((r) => r.status === 200)!.body as { id: string; version: number };
  assert.deepEqual(await documents(), [first.id]);
  assert.equal((await call('PATCH', `/blocks/${first.id}`, { type: 'doc', content: doc('the page') })).status, 200);

  const { status, body } = await call('GET', `/blocks/${first.id}/version`);
  assert.equal(status, 200);
  for (const change of [{ type: 'doc' }, { type: 'doc', content: doc('mine') }, { type: 'doc', content: doc('mine'), baseVersion: lines[2].version }, { type: 'doc', force: true }]) {
    const refused = await call('PATCH', `/blocks/${lines[2].id}`, change);
    assert.deepEqual([refused.status, refused.body.currentVersion], [409, body.version], JSON.stringify(change));
  }
  assert.deepEqual(await documents(), [first.id]);
  assert.equal((await call('GET', `/blocks/${lines[2].id}/version`)).body.version, lines[2].version, 'the block is as it was');

  assert.equal((await call('DELETE', `/blocks/${first.id}`)).status, 200);
  assert.equal((await call('PATCH', `/blocks/${lines[2].id}`, { type: 'doc' })).status, 200, 'the page has no document any more');
  assert.deepEqual(await documents(), [lines[2].id]);
  await app.close();
});

test('a block turned into the page\'s document by two requests at once: no conflict with itself', async () => {
  const { app, token, pageId } = await setup('Same Block User');
  const res = await app.inject({ method: 'POST', url: '/blocks', headers: auth(token), payload: { pageId, type: 'paragraph', content: '{"type":"doc"}' } });
  const { id } = JSON.parse(res.body) as { id: string };
  const turn = () => app.inject({ method: 'PATCH', url: `/blocks/${id}`, headers: auth(token), payload: { type: 'doc' } });
  for (const r of await Promise.all([turn(), turn(), turn()])) assert.equal(r.statusCode, 200, r.body);
  await app.close();
});

// Built as a string (not JSON.stringify of a deep object, which overflows the stack in the TEST itself).
function nestedDoc(depth: number): string {
  const open = '{"type":"blockquote","content":[';
  const leaf = '{"type":"paragraph","content":[{"type":"text","text":"x"}]}';
  return '{"type":"doc","content":[' + open.repeat(depth) + leaf + ']}'.repeat(depth) + ']}';
}

test('a deeply nested document is refused with 400 (not a 500), on create and update', async () => {
  const { app, token, workspaceId } = await setup('Deep User');
  const ok = await postDoc(app, token, workspaceId, nestedDoc(20));
  assert.equal(ok.statusCode, 200, 'ordinary nesting is fine');
  const created = JSON.parse(ok.body) as { id: string };

  const deep = nestedDoc(5000);
  const c = await postDoc(app, token, workspaceId, deep);
  assert.equal(c.statusCode, 400, c.body);
  const u = await app.inject({ method: 'PATCH', url: `/blocks/${created.id}`, headers: auth(token), payload: { content: deep } });
  assert.equal(u.statusCode, 400, u.body);
  await app.close();
});

test('sanitiser handles pageLink, heading level, and table nodes (strips extra attrs)', async () => {
  const { app, token, pageId } = await setup('New Nodes User');
  const linkedPageId = randomUUID();

  const doc = {
    type: 'doc',
    content: [
      {
        type: 'pageLink',
        attrs: { pageId: 'not-a-uuid', href: 'javascript:alert(1)' },
      },
      {
        type: 'pageLink',
        attrs: { pageId: linkedPageId, href: 'javascript:alert(1)', style: 'color:red' },
      },
      {
        type: 'heading',
        attrs: { level: 9, onclick: 'javascript:alert(1)' },
        content: [{ type: 'text', text: 'H4' }],
      },
      {
        type: 'table',
        attrs: { style: 'javascript:alert(1)' },
        content: [
          {
            type: 'tableRow',
            attrs: { onclick: 'alert(1)' },
            content: [
              {
                type: 'tableHeader',
                attrs: { colspan: 999, rowspan: 0, colwidth: [10, 200], style: 'color:red' },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col' }] }],
              },
              {
                type: 'tableCell',
                attrs: { colspan: 'bad', rowspan: 2.6, colwidth: [120, 240], href: 'javascript:alert(1)' },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Val' }] }],
              },
            ],
          },
        ],
      },
    ],
  };

  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(c.statusCode, 200, c.body);
  const stored = JSON.parse((JSON.parse(c.body) as { content: string }).content) as {
    content: Array<Record<string, unknown>>;
  };

  assert.equal(stored.content.length, 3, 'invalid pageLink is dropped');
  assert.deepStrictEqual(stored.content[0], { type: 'pageLink', attrs: { pageId: linkedPageId } });
  assert.deepStrictEqual(stored.content[1], {
    type: 'heading',
    attrs: { level: 4 },
    content: [{ type: 'text', text: 'H4' }],
  });

  const table = stored.content[2] as { attrs: Record<string, unknown>; content: Array<{ attrs: Record<string, unknown>; content: Array<{ attrs: Record<string, unknown> }> }> };
  assert.deepStrictEqual(table.attrs, {});
  assert.deepStrictEqual(table.content[0].attrs, {});
  assert.deepStrictEqual(table.content[0].content[0].attrs, { colspan: 20, rowspan: 1, colwidth: null });
  assert.deepStrictEqual(table.content[0].content[1].attrs, { colspan: 1, rowspan: 3, colwidth: [120, 240] });

  await app.close();
});

test('sanitiser handles taskItem indent: keeps 1..4, clamps >4, handles invalid/negative/float, omits 0', async () => {
  const { app, token, pageId } = await setup('TaskItem Indent User');
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: true, indent: 2, onclick: 'alert(1)' }, content: [{ type: 'text', text: 'two' }] },
          { type: 'taskItem', attrs: { checked: false, indent: 9 }, content: [{ type: 'text', text: 'nine' }] },
          { type: 'taskItem', attrs: { checked: false, indent: -1 }, content: [{ type: 'text', text: 'neg' }] },
          { type: 'taskItem', attrs: { checked: false, indent: 'x' }, content: [{ type: 'text', text: 'str' }] },
          { type: 'taskItem', attrs: { checked: false, indent: 1.6 }, content: [{ type: 'text', text: 'float' }] },
          { type: 'taskItem', attrs: { checked: true, indent: 0 }, content: [{ type: 'text', text: 'zero' }] },
          { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'text', text: 'omitted' }] },
        ],
      },
    ],
  };

  const c = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(c.statusCode, 200, c.body);
  const stored = JSON.parse((JSON.parse(c.body) as { content: string }).content) as {
    content: Array<{ content: Array<{ attrs: Record<string, unknown> }> }>;
  };
  const items = stored.content[0].content;
  assert.deepStrictEqual(items[0].attrs, { checked: true, indent: 2 });
  assert.deepStrictEqual(items[1].attrs, { checked: false, indent: 4 });
  assert.deepStrictEqual(items[2].attrs, { checked: false });
  assert.deepStrictEqual(items[3].attrs, { checked: false });
  assert.deepStrictEqual(items[4].attrs, { checked: false, indent: 2 });
  assert.deepStrictEqual(items[5].attrs, { checked: true });
  assert.deepStrictEqual(items[6].attrs, { checked: false });

  await app.close();
});

test('anonymous share write sanitises pageLink nodes through the same allowlist', async () => {
  const { app, token, pageId } = await setup('Share PageLink User');
  const linkedPageId = randomUUID();
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  const doc = {
    type: 'doc',
    content: [
      { type: 'pageLink', attrs: { pageId: 'bad-id', href: 'javascript:alert(1)' } },
      { type: 'pageLink', attrs: { pageId: linkedPageId, style: 'position:fixed' } },
    ],
  };

  const pubWrite = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: { blockId: randomUUID(), position: 'W', type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(pubWrite.statusCode, 200, pubWrite.body);

  const pubRead = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(pubRead.statusCode, 200, pubRead.body);
  const blocks = (JSON.parse(pubRead.body) as { blocks: Array<{ content: string | null }> }).blocks;
  const stored = JSON.parse(blocks[0].content!) as { content: Array<Record<string, unknown>> };
  assert.deepStrictEqual(stored.content, [{ type: 'pageLink', attrs: { pageId: linkedPageId } }]);

  await app.close();
});

// Pen test 2026-12-21 F3: the shared sanitiser now says WHY it refused (a size limit or content), for collab. The
// authenticated block write keeps its exact accept/reject results at every limit's boundary.
test('F3: the authenticated block write keeps its results at the depth, node-count and text-length boundaries', async () => {
  const { app, token, workspaceId } = await setup('Limits User');
  const post = (content: string) => postDoc(app, token, workspaceId, content);
  assert.equal((await post(nestedDoc(20))).statusCode, 200, 'ordinary nesting');
  const deep = await post(nestedDoc(63));
  assert.equal(deep.statusCode, 400, deep.body);
  assert.deepEqual(JSON.parse(deep.body), { error: 'document too deeply nested or too large' });
  const flat = (n: number) => '{"type":"doc","content":[' + Array.from({ length: n }, () => '{}').join(',') + ']}';
  assert.equal((await post(flat(49_999))).statusCode, 200, 'the most nodes accepted');
  const many = await post(flat(50_000));
  assert.equal(many.statusCode, 400, many.body);
  const long = await post(JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'y'.repeat(200_001) }] }] }));
  assert.equal(long.statusCode, 200, 'over-long text is cut, as before');
  const stored = JSON.parse((JSON.parse(long.body) as { content: string }).content) as { content: Array<{ content: Array<{ text: string }> }> };
  assert.equal(stored.content[0].content[0].text.length, 200_000);
  const script = await post('{"type":"doc","content":[{"type":"script"},{"type":"paragraph"}]}');
  assert.equal(script.statusCode, 200, 'forbidden nodes are dropped, as before');
  assert.equal((JSON.parse(script.body) as { content: string }).content, '{"type":"doc","content":[{"type":"paragraph"}]}');
  await app.close();
});
