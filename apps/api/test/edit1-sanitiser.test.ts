import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function setup(name: string): Promise<{ app: App; token: string; workspaceId: string; pageId: string }> {
  const app = buildApp();
  const email = `edit1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken } = JSON.parse(reg.body) as { accessToken: string };

  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const ws = JSON.parse(wsRes.body) as Array<{ id: string }>;

  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(accessToken),
    payload: { workspaceId: ws[0].id, title: 'Edit1 Test Page' },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const page = JSON.parse(pageRes.body) as { id: string };
  return { app, token: accessToken, workspaceId: ws[0].id, pageId: page.id };
}

test('edit1 marks round-trip valid underline, highlight, textStyle, and link on create and update', async () => {
  const { app, token, pageId } = await setup('Edit1 Valid');

  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'Underlined',
            marks: [{ type: 'underline', attrs: { style: 'color:red', onclick: 'alert(1)' } }],
          },
          {
            type: 'text',
            text: 'Highlighted',
            marks: [{ type: 'highlight', attrs: { color: 'Yellow', class: 'evil' } }],
          },
          {
            type: 'text',
            text: 'Colored',
            marks: [{ type: 'textStyle', attrs: { color: 'blue', fontSize: '99px' } }],
          },
          {
            type: 'text',
            text: 'Linked',
            marks: [
              {
                type: 'link',
                attrs: {
                  href: 'https://example.com/docs?a=1',
                  target: '_self',
                  rel: 'opener',
                  onclick: 'alert(1)',
                  style: 'position:fixed',
                },
              },
            ],
          },
          {
            type: 'text',
            text: 'Mailto',
            marks: [{ type: 'link', attrs: { href: 'mailto:team@example.com' } }],
          },
        ],
      },
    ],
  };

  const createRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(createRes.statusCode, 200, createRes.body);
  const created = JSON.parse(createRes.body) as { id: string; content: string };

  const stored = JSON.parse(created.content) as {
    content: Array<{ content: Array<{ text: string; marks?: Array<{ type: string; attrs?: Record<string, unknown> }> }> }>;
  };
  const nodes = stored.content[0].content;

  assert.deepStrictEqual(nodes[0].marks, [{ type: 'underline' }]);
  assert.deepStrictEqual(nodes[1].marks, [{ type: 'highlight', attrs: { color: 'yellow' } }]);
  assert.deepStrictEqual(nodes[2].marks, [{ type: 'textStyle', attrs: { color: 'blue' } }]);
  assert.deepStrictEqual(nodes[3].marks, [
    {
      type: 'link',
      attrs: {
        href: 'https://example.com/docs?a=1',
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      },
    },
  ]);
  assert.deepStrictEqual(nodes[4].marks, [
    {
      type: 'link',
      attrs: {
        href: 'mailto:team@example.com',
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      },
    },
  ]);

  // Also verify update block path preserves valid marks and strips extra attrs
  const updateDoc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'Updated link',
            marks: [{ type: 'link', attrs: { href: 'http://localhost:3000/test', class: 'bad' } }],
          },
        ],
      },
    ],
  };
  const updateRes = await app.inject({
    method: 'PATCH',
    url: `/blocks/${created.id}`,
    headers: auth(token),
    payload: { content: JSON.stringify(updateDoc) },
  });
  assert.equal(updateRes.statusCode, 200, updateRes.body);
  const updated = JSON.parse((JSON.parse(updateRes.body) as { content: string }).content) as {
    content: Array<{ content: Array<{ marks?: Array<{ type: string; attrs?: Record<string, unknown> }> }> }>;
  };
  assert.deepStrictEqual(updated.content[0].content[0].marks, [
    {
      type: 'link',
      attrs: {
        href: 'http://localhost:3000/test',
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      },
    },
  ]);

  await app.close();
});

test('edit1 sanitiser drops hostile link hrefs and invalid palette colors', async () => {
  const { app, token, pageId } = await setup('Edit1 Hostile');

  const hostileHrefs = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '//evil.example.com/phish',
    '/relative/path',
    'relative-page',
    'ftp://example.com/file',
    `https://example.com/${'a'.repeat(2050)}`,
    '',
  ];

  const doc = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          ...hostileHrefs.map((href, idx) => ({
            type: 'text',
            text: `bad-${idx}`,
            marks: [{ type: 'link', attrs: { href } }],
          })),
          {
            type: 'text',
            text: 'bad-color',
            marks: [
              { type: 'textStyle', attrs: { color: 'expression(alert(1))' } },
              { type: 'highlight', attrs: { color: '#123456' } },
            ],
          },
        ],
      },
    ],
  };

  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const stored = JSON.parse((JSON.parse(res.body) as { content: string }).content) as {
    content: Array<{ content: Array<{ text: string; marks?: unknown[] }> }>;
  };

  for (const node of stored.content[0].content) {
    assert.equal(node.marks, undefined, `expected marks to be dropped for ${node.text}`);
  }

  await app.close();
});

test('edit1 anonymous share-write sanitises hostile links and colors and preserves valid marks', async () => {
  const { app, token, pageId } = await setup('Edit1 Share');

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
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'Safe',
            marks: [
              { type: 'underline' },
              { type: 'textStyle', attrs: { color: 'red', style: 'position:fixed' } },
              { type: 'highlight', attrs: { color: 'blue' } },
              { type: 'link', attrs: { href: 'https://jotbury.example/ok', onclick: 'alert(1)' } },
            ],
          },
          {
            type: 'text',
            text: 'Evil',
            marks: [
              { type: 'link', attrs: { href: 'javascript:alert(document.cookie)' } },
              { type: 'textStyle', attrs: { color: '#000000' } },
              { type: 'highlight', attrs: { color: 'url(javascript:alert(1))' } },
            ],
          },
        ],
      },
    ],
  };

  const pubWrite = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: randomUUID(),
      position: 'W',
      type: 'doc',
      content: JSON.stringify(doc),
    },
  });
  assert.equal(pubWrite.statusCode, 200, pubWrite.body);

  const pubRead = await app.inject({ method: 'GET', url: `/share/${shareToken}` });
  assert.equal(pubRead.statusCode, 200, pubRead.body);
  const blocks = (JSON.parse(pubRead.body) as { blocks: Array<{ content: string | null }> }).blocks;
  const stored = JSON.parse(blocks[0].content!) as {
    content: Array<{ content: Array<{ text: string; marks?: Array<{ type: string; attrs?: Record<string, unknown> }> }> }>;
  };

  assert.deepStrictEqual(stored.content[0].content[0].marks, [
    { type: 'underline' },
    { type: 'textStyle', attrs: { color: 'red' } },
    { type: 'highlight', attrs: { color: 'blue' } },
    {
      type: 'link',
      attrs: {
        href: 'https://jotbury.example/ok',
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      },
    },
  ]);
  assert.equal(stored.content[0].content[1].marks, undefined);

  await app.close();
});

async function storeMarks(
  app: App,
  token: string,
  workspaceId: string,
  marks: Array<{ type: string; attrs?: Record<string, unknown> }>,
): Promise<Array<{ type: string; attrs?: Record<string, unknown> }> | undefined> {
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks }] }] };
  // A page takes one document only.
  const page = await app.inject({ method: 'POST', url: '/pages', headers: auth(token), payload: { workspaceId, title: 'Edit1 Marks' } });
  assert.equal(page.statusCode, 200, page.body);
  const pageId = (JSON.parse(page.body) as { id: string }).id;
  const res = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const stored = JSON.parse((JSON.parse(res.body) as { content: string }).content) as {
    content: Array<{ content: Array<{ marks?: Array<{ type: string; attrs?: Record<string, unknown> }> }> }>;
  };
  return stored.content[0].content[0].marks;
}

test('edit1 colours: every named colour is kept, legacy hex is rewritten to the name, anything else is dropped', async () => {
  const { app, token, workspaceId } = await setup('Edit1 Names');
  const names = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'];
  for (const name of names) {
    assert.deepStrictEqual(await storeMarks(app, token, workspaceId, [{ type: 'textStyle', attrs: { color: name } }]), [
      { type: 'textStyle', attrs: { color: name } },
    ]);
    assert.deepStrictEqual(await storeMarks(app, token, workspaceId, [{ type: 'highlight', attrs: { color: name } }]), [
      { type: 'highlight', attrs: { color: name } },
    ]);
  }
  // legacy hex from the first build
  assert.deepStrictEqual(await storeMarks(app, token, workspaceId, [{ type: 'textStyle', attrs: { color: '#d44c47' } }]), [
    { type: 'textStyle', attrs: { color: 'red' } },
  ]);
  assert.deepStrictEqual(await storeMarks(app, token, workspaceId, [{ type: 'highlight', attrs: { color: '#fef3c7' } }]), [
    { type: 'highlight', attrs: { color: 'yellow' } },
  ]);
  // a highlight hex is not a text colour and the other way round
  assert.equal(await storeMarks(app, token, workspaceId, [{ type: 'textStyle', attrs: { color: '#fef3c7' } }]), undefined);
  assert.equal(await storeMarks(app, token, workspaceId, [{ type: 'highlight', attrs: { color: '#d44c47' } }]), undefined);
  for (const bad of ['default', 'chartreuse', 'red; background:url(x)', 'var(--x)', 'rgb(0,0,0)', '#ff0000', '__proto__', 5]) {
    assert.equal(await storeMarks(app, token, workspaceId, [{ type: 'textStyle', attrs: { color: bad } }]), undefined, String(bad));
    assert.equal(await storeMarks(app, token, workspaceId, [{ type: 'highlight', attrs: { color: bad } }]), undefined, String(bad));
  }
  await app.close();
});

test('edit1 links keep the href exactly as the editor produced it (no trailing-slash rewrite)', async () => {
  const { app, token, workspaceId } = await setup('Edit1 Href');
  for (const href of ['https://example.com', 'http://example.com/a?b=1#c', 'mailto:team@example.com']) {
    const marks = await storeMarks(app, token, workspaceId, [{ type: 'link', attrs: { href } }]);
    assert.equal(marks?.[0].attrs?.href, href);
  }
  assert.equal(await storeMarks(app, token, workspaceId, [{ type: 'link', attrs: { href: 'https://a.com/a b' } }]), undefined);
  // Scheme looks right but the URL does not parse (no host), and a mailto with no address: both dropped.
  assert.equal(await storeMarks(app, token, workspaceId, [{ type: 'link', attrs: { href: 'https://' } }]), undefined);
  assert.equal(await storeMarks(app, token, workspaceId, [{ type: 'link', attrs: { href: 'mailto:' } }]), undefined);
  await app.close();
});
