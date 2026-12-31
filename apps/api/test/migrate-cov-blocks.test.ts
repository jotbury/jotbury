// Pure-function unit tests for migrate/blocks-map.ts (fake data only).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapCellFiles,
  mapNotionBlocks,
  mapRichTextArray,
  type BlockMapContext,
  type MediaUploader,
} from '../src/migrate/blocks-map.ts';
import type { DownloadedFileRecord, NotionBlock, NotionFileRef } from '../src/migrate/types.ts';
import { docToHtml } from '@jotbury/shared';

function makeCtx(overrides?: Partial<BlockMapContext>): {
  ctx: BlockMapContext;
  warnings: string[];
} {
  const warnings: string[] = [];
  const defaultMedia: MediaUploader = {
    async uploadImage(rec) {
      return `img-${rec.localName}`;
    },
    async uploadFile(rec) {
      return `file-${rec.localName}`;
    },
  };
  const ctx: BlockMapContext = {
    manifest: {
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [],
      pageIds: [],
      rowIds: [],
      lastEdited: {},
      files: {},
    },
    idMap: {
      version: 1,
      workspaceId: 'ws-1',
      importId: 'imp-1',
      entries: {},
    },
    usersByNotionIdOrEmail: new Map(),
    syncedBlocks: new Map(),
    media: defaultMedia,
    warn: (k) => warnings.push(k),
    fileUrlKey: (u) => u.split('?')[0] ?? u,
    ...overrides,
  };
  return { ctx, warnings };
}

test('a line break inside a text is one in Jotbury: in the editor and in what is taken out of Jotbury', async () => {
  const text = [
    { type: 'text', plain_text: 'One\nTwo\n', annotations: { bold: true } },
    { type: 'text', plain_text: '\nFour' },
    { type: 'mention', plain_text: 'The\nlink', mention: { type: 'link_mention', link_mention: { href: 'https://example.com/a' } } },
  ];
  const content = await mapNotionBlocks([
    { id: 'l1', type: 'paragraph', paragraph: { rich_text: text } },
    { id: 'l2', type: 'code', code: { rich_text: [{ type: 'text', plain_text: 'a\nb' }], language: 'sql' } },
  ] as never, makeCtx().ctx);
  const line = { type: 'hardBreak' };
  const strong = (words: string) => ({ type: 'text', text: words, marks: [{ type: 'bold' }] });
  const link = (words: string) => ({ type: 'text', text: words, marks: [{ type: 'link', attrs: { href: 'https://example.com/a' } }] });
  assert.deepEqual(content[0].content, [strong('One'), line, strong('Two'), line, line, { type: 'text', text: 'Four' }, link('The'), line, link('link')]);
  assert.deepEqual(content[1].content, [{ type: 'text', text: 'a\nb' }]);
  assert.match(docToHtml({ type: 'doc', content }), /<strong>One<\/strong><br><strong>Two<\/strong><br><br>Four/);
});

test('mapRichTextArray covers colors, equations, mentions, links, and empty/non-array inputs', () => {
  const { ctx, warnings } = makeCtx({
    usersByNotionIdOrEmail: new Map([
      ['alice@example.com', { id: 'u-alice', name: 'Alice' }],
      ['nu-by-id', { id: 'u-bob', name: 'Bob' }],
    ]),
    idMap: {
      version: 1,
      workspaceId: 'ws-1',
      importId: 'imp-1',
      entries: {
        'pg-ok': { jotburyId: 'jotbury-pg-1', kind: 'page', notionId: 'pg-ok' },
        'db-with-host': {
          jotburyId: 'jotbury-db-1',
          kind: 'database',
          hostingPageId: 'jotbury-host-1',
          notionId: 'db-with-host',
        },
        'db-no-host': { jotburyId: 'jotbury-db-2', kind: 'database', notionId: 'db-no-host' },
      },
    },
  });

  // Non-array
  assert.deepEqual(mapRichTextArray(null, ctx), []);

  const nodes = mapRichTextArray(
    [
      // Equation without expression -> falls back to plain_text, then ''
      { type: 'equation', plain_text: 'x^2' },
      { type: 'equation' },
      // User mentions: by email, by id, unmatched (with and without plain_text/name)
      { type: 'mention', plain_text: '@Alice', mention: { type: 'user', user: { id: 'u1', person: { email: 'ALICE@example.com' } } } },
      { type: 'mention', plain_text: '@Bob', mention: { type: 'user', user: { id: 'nu-by-id' } } },
      { type: 'mention', plain_text: '', mention: { type: 'user', user: { id: 'nu-miss', name: 'Ghost' } } },
      { type: 'mention', plain_text: '', mention: { type: 'user', user: { id: 'nu-miss2' } } },
      // Page mentions: resolved (with/without plain_text) and unresolved
      { type: 'mention', plain_text: '', mention: { type: 'page', page: { id: 'pg-ok' } } },
      { type: 'mention', plain_text: 'Missing Pg', mention: { type: 'page', page: { id: 'pg-miss' } } },
      { type: 'mention', plain_text: '', mention: { type: 'page', page: { id: 'pg-miss' } } },
      // Database mentions: hostingPageId, jotburyId fallback, unresolved
      { type: 'mention', plain_text: '', mention: { type: 'database', database: { id: 'db-with-host' } } },
      { type: 'mention', plain_text: 'DB2', mention: { type: 'database', database: { id: 'db-no-host' } } },
      { type: 'mention', plain_text: '', mention: { type: 'database', database: { id: 'db-miss' } } },
      { type: 'mention', plain_text: 'Missing DB', mention: { type: 'database', database: { id: 'db-miss' } } },
      // Date mentions: valid ISO with/without plain_text, invalid date string
      { type: 'mention', plain_text: '', mention: { type: 'date', date: { start: '2026-12-01T10:00:00Z' } } },
      { type: 'mention', plain_text: 'Dec 1', mention: { type: 'date', date: { start: '2026-12-01' } } },
      { type: 'mention', plain_text: '', mention: { type: 'date', date: { start: 'bad-date' } } },
      // link_preview & link_mention: safe url, unsafe url with label, empty
      { type: 'mention', plain_text: '', mention: { type: 'link_preview', link_preview: { url: 'https://example.com' } } },
      { type: 'mention', plain_text: '', href: 'javascript:alert(1)', mention: { type: 'link_mention', link_mention: { title: 'Unsafe' } } },
      { type: 'mention', plain_text: '', mention: { type: 'link_preview', link_preview: {} } },
      // Text with text.content fallback, empty text, invalid colors, text.link.url
      { type: 'text', text: { content: 'FromContent', link: { url: 'https://example.org' } }, annotations: { color: 'neon_background' as never } },
      { type: 'text', text: { content: 'BadColor' }, annotations: { color: 'neon' as never, bold: true } },
      { type: 'text', plain_text: 'RedText', annotations: { color: 'red' } },
      { type: 'text', plain_text: '' },
    ],
    ctx,
  );

  assert.ok(nodes.some((n) => n.type === 'mathInline' && n.attrs?.latex === 'x^2'));
  assert.ok(nodes.some((n) => n.type === 'mathInline' && n.attrs?.latex === ''));
  assert.ok(nodes.some((n) => n.type === 'mention' && n.attrs?.kind === 'user' && n.attrs?.id === 'u-alice'));
  assert.ok(nodes.some((n) => n.type === 'mention' && n.attrs?.kind === 'user' && n.attrs?.id === 'u-bob'));
  assert.ok(nodes.some((n) => n.type === 'text' && n.text === '@Ghost'));
  assert.ok(nodes.some((n) => n.type === 'text' && n.text === '@User'));
  assert.ok(nodes.some((n) => n.type === 'mention' && n.attrs?.kind === 'page' && n.attrs?.id === 'jotbury-host-1'));
  assert.ok(nodes.some((n) => n.type === 'mention' && n.attrs?.kind === 'page' && n.attrs?.id === 'jotbury-db-2'));
  assert.ok(nodes.some((n) => n.type === 'mention' && n.attrs?.kind === 'date' && n.attrs?.id === '2026-12-01'));
  assert.ok(nodes.some((n) => n.type === 'text' && n.text === 'bad-date'));
  assert.ok(nodes.some((n) => n.type === 'text' && n.text === 'https://example.com' && n.marks?.[0]?.type === 'link'));
  assert.ok(nodes.some((n) => n.type === 'text' && n.text === 'Unsafe' && !n.marks));
  assert.ok(nodes.some((n) => n.type === 'text' && n.text === 'FromContent' && n.marks?.[0]?.type === 'link'));
  assert.ok(warnings.includes('unmatched_user_mention'));
  assert.ok(warnings.includes('unresolved_page_mention'));
  assert.ok(warnings.includes('unresolved_database_mention'));
});

test('mapNotionBlocks covers all block types, fallbacks, lists, tables, columns, and media', async () => {
  const { ctx, warnings } = makeCtx({
    manifest: {
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [],
      pageIds: [],
      rowIds: [],
      lastEdited: {},
      files: {
        'https://cdn.local/vid.mp4': { localName: 'vid.mp4', originalName: 'vid.mp4', mime: 'video/mp4', sizeBytes: 10 },
        'https://cdn.local/aud.mp3': { localName: 'aud.mp3', originalName: 'aud.mp3', mime: 'audio/mpeg', sizeBytes: 10 },
        'https://cdn.local/doc.pdf': { localName: 'doc.pdf', originalName: 'doc.pdf', mime: 'application/pdf', sizeBytes: 10 },
        'https://cdn.local/fail.png': { localName: 'fail.png', originalName: 'fail.png', mime: 'image/png', sizeBytes: 10 },
      },
    },
    idMap: {
      version: 1,
      workspaceId: 'ws-1',
      importId: 'imp-1',
      entries: {
        'cp-found': { jotburyId: 'jotbury-cp-1', kind: 'page', notionId: 'cp-found' },
        'db-linked': { jotburyId: 'jotbury-db-1', kind: 'database', hostingPageId: 'jotbury-db-host', notionId: 'db-linked' },
      },
    },
    media: {
      async uploadImage(rec) {
        return rec.localName === 'fail.png' ? null : `img-${rec.localName}`;
      },
      async uploadFile(rec) {
        return rec.localName === 'fail.png' ? null : `file-${rec.localName}`;
      },
    },
  });

  const blocks: NotionBlock[] = [
    // Empty paragraph without payload
    { object: 'block', id: 'p0', type: 'paragraph' },
    // Headings 1, 2, 3 (toggleable and non-toggleable, empty and non-empty)
    { object: 'block', id: 'h1', type: 'heading_1', heading_1: { rich_text: [{ type: 'text', plain_text: 'H1' }], is_toggleable: true } },
    { object: 'block', id: 'h2', type: 'heading_2', heading_2: { rich_text: [] } },
    { object: 'block', id: 'h3', type: 'heading_3', heading_3: { rich_text: [{ type: 'text', plain_text: 'H3' }], color: 'blue' } },
    // Empty toggle
    { object: 'block', id: 't0', type: 'toggle', toggle: { rich_text: [] } },
    // Empty quote without color
    { object: 'block', id: 'q0', type: 'quote', quote: { rich_text: [] } },
    // Callout without emoji, with text color only; and callout without color
    { object: 'block', id: 'c1', type: 'callout', callout: { rich_text: [{ type: 'text', plain_text: 'C1' }], color: 'red' } },
    { object: 'block', id: 'c2', type: 'callout', callout: { rich_text: [] } },
    // Empty code & equation without expression
    { object: 'block', id: 'cd0', type: 'code', code: { rich_text: [], language: 'plain text' } },
    { object: 'block', id: 'eq0', type: 'equation', equation: {} },
    // Table with row header, non-table_row child, row without cells, and empty table
    {
      object: 'block',
      id: 'tbl1',
      type: 'table',
      table: { has_column_header: false, has_row_header: true },
      children: [
        { object: 'block', id: 'skip', type: 'paragraph' },
        { object: 'block', id: 'tr1', type: 'table_row', table_row: { cells: [[{ type: 'text', plain_text: 'R1C1' }], []] } },
        { object: 'block', id: 'tr2', type: 'table_row' },
      ],
    },
    { object: 'block', id: 'tbl-empty', type: 'table', table: {}, children: [] },
    // Column list with 1 column (falls back to flatMap) + non-column child + column without children
    {
      object: 'block',
      id: 'collist1',
      type: 'column_list',
      children: [
        { object: 'block', id: 'notcol', type: 'paragraph' },
        { object: 'block', id: 'col-only', type: 'column' },
      ],
    },
    // Image: external url, missing/unsafe url -> callout, upload returning null
    { object: 'block', id: 'img-ext', type: 'image', image: { type: 'external', external: { url: 'https://example.com/pic.png' }, caption: [] } },
    { object: 'block', id: 'img-bad', type: 'image', image: { type: 'external', external: {} } },
    { object: 'block', id: 'img-null', type: 'image', image: { type: 'file', file: {} } },
    { object: 'block', id: 'img-unk', type: 'image', image: { type: 'unknown' } },
    { object: 'block', id: 'img-upload-fail', type: 'image', image: { type: 'file', file: { url: 'https://cdn.local/fail.png' } } },
    // Video, audio, file, pdf: uploaded, external fallback -> bookmark, invalid url -> callout
    { object: 'block', id: 'vid1', type: 'video', video: { type: 'file', file: { url: 'https://cdn.local/vid.mp4' }, caption: [{ type: 'text', plain_text: 'Vid' }] } },
    { object: 'block', id: 'aud1', type: 'audio', audio: { type: 'file', file: { url: 'https://cdn.local/aud.mp3' } } },
    { object: 'block', id: 'pdf1', type: 'pdf', pdf: { type: 'file', file: { url: 'https://cdn.local/doc.pdf' } } },
    { object: 'block', id: 'file-ext', type: 'file', file: { type: 'external', external: { url: 'https://example.com/f.zip' } } },
    { object: 'block', id: 'file-bad', type: 'file', file: { type: 'external', external: { url: 'javascript:bad()' } } },
    // Bookmark invalid url
    { object: 'block', id: 'bm-bad', type: 'bookmark', bookmark: { url: 'javascript:alert(1)' } },
    { object: 'block', id: 'lp-missing', type: 'link_preview', link_preview: {} },
    // Embed: non-embeddable safe url -> bookmark, unsafe/missing url -> callout
    { object: 'block', id: 'emb-bm', type: 'embed', embed: { url: 'https://example.com/article' } },
    { object: 'block', id: 'emb-bad', type: 'embed', embed: { url: 'javascript:alert(1)' } },
    { object: 'block', id: 'emb-empty', type: 'embed', embed: {} },
    // child_page: resolved and unresolved
    { object: 'block', id: 'cp-found', type: 'child_page', child_page: { title: 'Found' } },
    { object: 'block', id: 'cp-miss', type: 'child_page', child_page: { title: 'Unlinked Sub' } },
    { object: 'block', id: 'cp-miss-notitle', type: 'child_page', child_page: {} },
    // child_database: unresolved (with and without title)
    { object: 'block', id: 'cd-miss', type: 'child_database', child_database: { title: 'Unlinked DB' } },
    { object: 'block', id: 'cd-miss-notitle', type: 'child_database', child_database: {} },
    // link_to_page: database_id resolved, and unresolved
    { object: 'block', id: 'ltp-db', type: 'link_to_page', link_to_page: { type: 'database_id', database_id: 'db-linked' } },
    { object: 'block', id: 'ltp-miss', type: 'link_to_page', link_to_page: { type: 'comment_id' } },
    // synced_block: original owner (synced_from: null) with children, and missing synced_from target
    {
      object: 'block',
      id: 'sb-owner',
      type: 'synced_block',
      synced_block: { synced_from: null },
      children: [{ object: 'block', id: 'sb-c1', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'OwnerSynced' }] } }],
    },
    { object: 'block', id: 'sb-missing-src', type: 'synced_block', synced_block: { synced_from: { block_id: 'nope' } } },
    // Lists without payload / empty text / no children
    { object: 'block', id: 'bl-empty', type: 'bulleted_list_item' },
    { object: 'block', id: 'nl-empty', type: 'numbered_list_item' },
    { object: 'block', id: 'td-empty', type: 'to_do' },
  ];

  const nodes = await mapNotionBlocks(blocks, ctx);

  assert.ok(nodes.some((n) => n.type === 'heading' && n.attrs?.level === 1 && n.attrs?.collapsible === true));
  assert.ok(nodes.some((n) => n.type === 'heading' && n.attrs?.level === 2));
  assert.ok(nodes.some((n) => n.type === 'heading' && n.attrs?.level === 3));
  assert.ok(nodes.some((n) => n.type === 'toggle'));
  assert.ok(nodes.some((n) => n.type === 'blockquote'));
  assert.ok(nodes.some((n) => n.type === 'callout' && n.attrs?.icon === '💡' && n.attrs?.color === 'red'));
  assert.ok(nodes.some((n) => n.type === 'video' && n.attrs?.fileId === 'file-vid.mp4'));
  assert.ok(nodes.some((n) => n.type === 'audio' && n.attrs?.fileId === 'file-aud.mp3'));
  assert.ok(nodes.some((n) => n.type === 'fileBlock' && n.attrs?.fileId === 'file-doc.pdf'));
  assert.ok(nodes.some((n) => n.type === 'pageLink' && n.attrs?.pageId === 'jotbury-cp-1'));
  assert.ok(nodes.some((n) => n.type === 'pageLink' && n.attrs?.pageId === 'jotbury-db-host'));
  assert.ok(nodes.some((n) => n.type === 'paragraph' && n.content?.[0]?.text === 'OwnerSynced'));
  assert.ok(warnings.includes('image_fallback'));
  assert.ok(warnings.includes('file_fallback'));
  assert.ok(warnings.includes('invalid_bookmark_url'));
  assert.ok(warnings.includes('embed_to_bookmark'));
  assert.ok(warnings.includes('unsupported_embed'));
  assert.ok(warnings.includes('unresolved_link_to_page'));
  const emptyTodoList = nodes.find(
    (n) => n.type === 'taskList' && n.content?.some((it) => it.type === 'taskItem' && it.content === undefined),
  );
  assert.ok(emptyTodoList);
});

test('mapNotionBlocks maps nested to_do up to depth 4, caps deeper nesting, and splits on non-to_do children', async () => {
  const { ctx } = makeCtx();

  // Depth 0 -> 1 -> 2 -> 3 -> 4 -> 5 (capped at 4), plus a non-to_do child splitting the list.
  const deepTodo: NotionBlock = {
    object: 'block',
    id: 'td-0',
    type: 'to_do',
    to_do: { checked: true, rich_text: [{ type: 'text', plain_text: 'L0' }] },
    children: [
      {
        object: 'block',
        id: 'td-1',
        type: 'to_do',
        to_do: { checked: false, rich_text: [{ type: 'text', plain_text: 'L1' }] },
        children: [
          {
            object: 'block',
            id: 'td-2',
            type: 'to_do',
            to_do: { checked: false, rich_text: [{ type: 'text', plain_text: 'L2' }] },
            children: [
              {
                object: 'block',
                id: 'td-3',
                type: 'to_do',
                to_do: { checked: false, rich_text: [{ type: 'text', plain_text: 'L3' }] },
                children: [
                  {
                    object: 'block',
                    id: 'td-4',
                    type: 'to_do',
                    to_do: { checked: false, rich_text: [{ type: 'text', plain_text: 'L4' }] },
                    children: [
                      {
                        object: 'block',
                        id: 'td-5',
                        type: 'to_do',
                        to_do: { checked: false, rich_text: [{ type: 'text', plain_text: 'L5' }] },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            object: 'block',
            id: 'td-split-p',
            type: 'paragraph',
            paragraph: { rich_text: [{ type: 'text', plain_text: 'Split paragraph' }] },
          },
          {
            object: 'block',
            id: 'td-after-split',
            type: 'to_do',
            to_do: { checked: true, rich_text: [{ type: 'text', plain_text: 'After split' }] },
          },
        ],
      },
    ],
  };

  const trailingSplitTodo: NotionBlock = {
    object: 'block',
    id: 'td-tail',
    type: 'to_do',
    to_do: { checked: false, rich_text: [{ type: 'text', plain_text: 'Tail' }] },
    children: [
      {
        object: 'block',
        id: 'td-tail-p',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', plain_text: 'Trailing para' }] },
      },
    ],
  };

  const out = await mapNotionBlocks([deepTodo, trailingSplitTodo], ctx);
  assert.equal(out.length, 4);
  assert.equal(out[0].type, 'taskList');
  assert.deepStrictEqual(
    out[0].content?.map((n) => ({ text: n.content?.[0]?.text, attrs: n.attrs })),
    [
      { text: 'L0', attrs: { checked: true } },
      { text: 'L1', attrs: { checked: false, indent: 1 } },
      { text: 'L2', attrs: { checked: false, indent: 2 } },
      { text: 'L3', attrs: { checked: false, indent: 3 } },
      { text: 'L4', attrs: { checked: false, indent: 4 } },
      { text: 'L5', attrs: { checked: false, indent: 4 } },
    ],
  );
  assert.equal(out[1].type, 'paragraph');
  assert.equal(out[1].content?.[0]?.text, 'Split paragraph');
  assert.equal(out[2].type, 'taskList');
  assert.deepStrictEqual(
    out[2].content?.map((n) => ({ text: n.content?.[0]?.text, attrs: n.attrs })),
    [
      { text: 'After split', attrs: { checked: true, indent: 2 } },
      { text: 'Tail', attrs: { checked: false } },
    ],
  );
  assert.equal(out[3].type, 'paragraph');
  assert.equal(out[3].content?.[0]?.text, 'Trailing para');
});

test('the files of a cell: files into the cell as long as there is room, pictures, links and the rest below', async () => {
  const kept = (localName: string, mime: string | null): [string, DownloadedFileRecord] => [`https://f/${localName}`, { localName, originalName: localName, mime, sizeBytes: 5 }];
  const manifest = {
    files: Object.fromEntries([
      kept('ok.png', 'image/png'), kept('bad.png', 'image/png'), kept('v.mp4', 'video/mp4'), kept('a.mp3', 'audio/mpeg'), kept('f.pdf', null), kept('bad.bin', null),
    ]),
  } as unknown as BlockMapContext['manifest'];
  const media: MediaUploader = {
    uploadImage: async (rec) => (rec.localName === 'bad.png' ? null : `img-${rec.localName}`),
    uploadFile: async (rec) => (rec.localName === 'bad.bin' ? null : `file-${rec.localName}`),
  };
  const cell = async (room: number, ...files: NotionFileRef[]) => {
    const warnings: string[] = [];
    const { refs, blocks } = await mapCellFiles('Papers', files, room, { manifest, media, fileUrlKey: (url) => url, warn: (w) => warnings.push(w) });
    return { refs: refs.map((r) => `${r.fileId} ${r.name}`), blocks: blocks.map((b) => [b.type, b.attrs?.imageId ?? b.attrs?.fileId ?? b.attrs?.url ?? b.content?.[0].text]), warnings };
  };
  const file = (name: string, called?: string): NotionFileRef => ({ type: 'file', file: { url: `https://f/${name}` }, ...(called ? { name: called } : {}) });

  assert.deepEqual(await cell(10), { refs: [], blocks: [], warnings: [] });
  assert.deepEqual(await cell(2, file('ok.png'), file('bad.png', 'Named'), file('v.mp4'), file('a.mp3'), file('f.pdf')), {
    refs: ['file-bad.png Named', 'file-v.mp4 v.mp4'],
    blocks: [['heading', 'Papers'], ['image', 'img-ok.png'], ['audio', 'file-a.mp3'], ['fileBlock', 'file-f.pdf']],
    warnings: [],
  });
  assert.deepEqual((await cell(0, file('v.mp4'))).blocks, [['heading', 'Papers'], ['video', 'file-v.mp4']]);
  assert.deepEqual(await cell(10, file('bad.bin'), file('not-there.pdf'), { type: 'file' }), {
    refs: [], blocks: [], warnings: ['row_file_upload_failed', 'row_file_missing', 'row_file_missing'],
  });
  const links = await cell(10, { type: 'external', external: { url: 'https://e/a film.mp4' } }, { type: 'external', name: 'odd', external: { url: 'ftp://e/x' } }, { type: 'external' });
  assert.deepEqual([links.blocks, links.warnings], [[['heading', 'Papers'], ['bookmark', 'https://e/a%20film.mp4'], ['paragraph', 'odd (ftp://e/x)']], ['row_file_missing']]);
});
