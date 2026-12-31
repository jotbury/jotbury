// Unit tests for Notion importer fixes: heading_4, table_row/column warnings, and ZIP fallback.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapNotionBlocks,
  type BlockMapContext,
  type MediaUploader,
} from '../src/migrate/blocks-map.ts';
import type { DownloadedFileRecord, NotionBlock } from '../src/migrate/types.ts';
import { buildSingleFileZip, crc32, sanitizeZipEntryName } from '../src/migrate/zip.ts';
import { uploadFileWithZipFallback } from '../src/migrate/import.ts';
import { UnsupportedMediaTypeError, type StoredFile, type uploadFile } from '../src/files/service.ts';

function makeCtx(): { ctx: BlockMapContext; warnings: string[] } {
  const warnings: string[] = [];
  const media: MediaUploader = {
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
    media,
    warn: (k) => warnings.push(k),
    fileUrlKey: (u) => u.split('?')[0] ?? u,
  };
  return { ctx, warnings };
}

function parseSingleEntryZip(zip: Buffer): {
  localSig: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  entryName: string;
  data: Buffer;
  centralSig: number;
  eocdSig: number;
} {
  const localSig = zip.readUInt32LE(0);
  const method = zip.readUInt16LE(8);
  const crc = zip.readUInt32LE(14);
  const compressedSize = zip.readUInt32LE(18);
  const uncompressedSize = zip.readUInt32LE(22);
  const nameLen = zip.readUInt16LE(26);
  const extraLen = zip.readUInt16LE(28);
  const nameStart = 30;
  const entryName = zip.subarray(nameStart, nameStart + nameLen).toString('utf8');
  const dataStart = nameStart + nameLen + extraLen;
  const data = zip.subarray(dataStart, dataStart + compressedSize);
  const centralOffset = dataStart + compressedSize;
  const centralSig = zip.readUInt32LE(centralOffset);
  const centralNameLen = zip.readUInt16LE(centralOffset + 28);
  const centralExtraLen = zip.readUInt16LE(centralOffset + 30);
  const centralCommentLen = zip.readUInt16LE(centralOffset + 32);
  const eocdOffset = centralOffset + 46 + centralNameLen + centralExtraLen + centralCommentLen;
  const eocdSig = zip.readUInt32LE(eocdOffset);

  return {
    localSig,
    method,
    crc,
    compressedSize,
    uncompressedSize,
    entryName,
    data,
    centralSig,
    eocdSig,
  };
}

test('Fix 1: heading_4 maps to heading level 4 with text, color, children below it, and no warning', async () => {
  const { ctx, warnings } = makeCtx();
  const blocks: NotionBlock[] = [
    {
      object: 'block',
      id: 'h4-1',
      type: 'heading_4',
      heading_4: {
        rich_text: [{ type: 'text', plain_text: 'Sub-subheading' }],
        color: 'green',
        is_toggleable: true,
      },
      children: [
        {
          object: 'block',
          id: 'h4-child',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', plain_text: 'Nested' }] },
        },
      ],
    },
    {
      object: 'block',
      id: 'h4-2',
      type: 'heading_4',
      heading_4: {
        rich_text: [{ type: 'text', plain_text: 'Plain H4' }],
      },
    },
  ];

  const nodes = await mapNotionBlocks(blocks, ctx);
  assert.equal(warnings.length, 0);
  assert.deepEqual(nodes, [
    {
      type: 'heading',
      attrs: {
        level: 4, // Jotbury folds headings 1 to 3 only: what is under this one stands open below it
        blockColor: { text: 'green' },
      },
      content: [{ type: 'text', text: 'Sub-subheading' }],
    },
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'Nested' }],
    },
    {
      type: 'heading',
      attrs: { level: 4 },
      content: [{ type: 'text', text: 'Plain H4' }],
    },
  ]);
});

test('Fix 2: table (3 rows) and column_list (2 columns) emit zero unsupported_block warnings; stray table_row/column ignored; unknown still warns', async () => {
  const { ctx, warnings } = makeCtx();
  const blocks: NotionBlock[] = [
    {
      object: 'block',
      id: 'tbl-3rows',
      type: 'table',
      table: { has_column_header: true, has_row_header: false },
      children: [
        {
          object: 'block',
          id: 'r1',
          type: 'table_row',
          table_row: { cells: [[{ type: 'text', plain_text: 'H1' }], [{ type: 'text', plain_text: 'H2' }]] },
        },
        {
          object: 'block',
          id: 'r2',
          type: 'table_row',
          table_row: { cells: [[{ type: 'text', plain_text: 'A1' }], [{ type: 'text', plain_text: 'A2' }]] },
        },
        {
          object: 'block',
          id: 'r3',
          type: 'table_row',
          table_row: { cells: [[{ type: 'text', plain_text: 'B1' }], [{ type: 'text', plain_text: 'B2' }]] },
        },
      ],
    },
    {
      object: 'block',
      id: 'cols-2',
      type: 'column_list',
      children: [
        {
          object: 'block',
          id: 'c1',
          type: 'column',
          children: [
            { object: 'block', id: 'c1p', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'Left' }] } },
          ],
        },
        {
          object: 'block',
          id: 'c2',
          type: 'column',
          children: [
            { object: 'block', id: 'c2p', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', plain_text: 'Right' }] } },
          ],
        },
      ],
    },
    // Stray table_row and column should not warn or become callouts
    { object: 'block', id: 'stray-row', type: 'table_row', table_row: { cells: [] } },
    { object: 'block', id: 'stray-col', type: 'column', children: [] },
  ];

  const nodes = await mapNotionBlocks(blocks, ctx);
  assert.equal(warnings.filter((w) => w === 'unsupported_block').length, 0);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].type, 'table');
  assert.equal(nodes[0].content?.length, 3);
  assert.equal(nodes[0].content?.[0].content?.[0].type, 'tableHeader');
  assert.equal(nodes[0].content?.[1].content?.[0].type, 'tableCell');
  assert.equal(nodes[1].type, 'columnList');
  assert.equal(nodes[1].content?.length, 2);
  assert.equal(nodes[1].content?.[0].type, 'column');
  assert.equal(nodes[1].content?.[1].type, 'column');

  // Genuinely unknown block still warns
  const unknownNodes = await mapNotionBlocks(
    [{ object: 'block', id: 'unk-1', type: 'mystery_block' }],
    ctx,
  );
  assert.deepEqual(warnings, ['unsupported_block']);
  assert.equal(unknownNodes[0].type, 'callout');
});

test('Fix 3: sanitizeZipEntryName strips paths, dots, and truncates safely', () => {
  assert.equal(sanitizeZipEntryName(null), 'file');
  assert.equal(sanitizeZipEntryName(undefined), 'file');
  assert.equal(sanitizeZipEntryName(''), 'file');
  assert.equal(sanitizeZipEntryName('   '), 'file');
  assert.equal(sanitizeZipEntryName('.'), 'file');
  assert.equal(sanitizeZipEntryName('..'), 'file');
  assert.equal(sanitizeZipEntryName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeZipEntryName('dir/../../..'), 'file');
  assert.equal(sanitizeZipEntryName('dir/sub/page.html'), 'page.html');
  assert.equal(sanitizeZipEntryName('C:\\tmp\\report.html'), 'report.html');
  assert.equal(sanitizeZipEntryName('foo..bar.html'), 'foo.bar.html');
  const longName = `${'a'.repeat(250)}.html`;
  assert.equal(sanitizeZipEntryName(longName).length, 200);
});

test('Fix 3: buildSingleFileZip builds a valid single-entry stored ZIP with matching CRC-32', () => {
  const html = Buffer.from('<!doctype html><html><body>Hello</body></html>', 'utf8');
  const zip = buildSingleFileZip('dir/page..html', html);
  const parsed = parseSingleEntryZip(zip);

  assert.equal(parsed.localSig, 0x04034b50);
  assert.equal(parsed.centralSig, 0x02014b50);
  assert.equal(parsed.eocdSig, 0x06054b50);
  assert.equal(parsed.method, 0);
  assert.equal(parsed.entryName, 'page.html');
  assert.equal(parsed.compressedSize, html.length);
  assert.equal(parsed.uncompressedSize, html.length);
  assert.equal(parsed.crc, crc32(html));
  assert.ok(parsed.data.equals(html));

  // Empty payload also works cleanly
  const emptyZip = buildSingleFileZip('empty.html', Buffer.alloc(0));
  const emptyParsed = parseSingleEntryZip(emptyZip);
  assert.equal(emptyParsed.localSig, 0x04034b50);
  assert.equal(emptyParsed.uncompressedSize, 0);
  assert.equal(emptyParsed.crc, 0);
  assert.equal(emptyParsed.data.length, 0);
});

test('Fix 3: uploadFileWithZipFallback retries once on UnsupportedMediaTypeError and caches/warns', async () => {
  const rec: DownloadedFileRecord = {
    localName: '00000000-0000-4000-8000-000000000001.html',
    originalName: 'dir/index.html',
    mime: 'text/html',
    sizeBytes: 25,
  };
  const bytes = Buffer.from('<html><body>hi</body></html>', 'utf8');
  const fakeStored: StoredFile = {
    id: 'stored-zip-1',
    workspaceId: 'ws-1',
    pageId: 'pg-1',
    kind: 'file',
    originalName: 'index.html.zip',
    mime: 'application/zip',
    ext: 'zip',
    sizeBytes: 100,
    sha256: 'abc',
  };

  // 1. First throws UnsupportedMediaTypeError, second succeeds with .zip
  const calls: Array<{ filename?: string | null; claimedMime?: string | null; preferredKind?: string | null; bytes: Buffer }> = [];
  const warnings1: string[] = [];
  const mockRetryOk: typeof uploadFile = async (_uid, _pid, input) => {
    calls.push(input);
    if (calls.length === 1) throw new UnsupportedMediaTypeError();
    return fakeStored;
  };
  const res1 = await uploadFileWithZipFallback('u-1', 'pg-1', rec, bytes, 'file', (k) => warnings1.push(k), mockRetryOk);
  assert.equal(res1.id, 'stored-zip-1');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].filename, 'dir/index.html');
  assert.equal(calls[1].filename, 'index.html.zip');
  assert.equal(calls[1].claimedMime, 'application/zip');
  assert.equal(calls[1].preferredKind, 'file');
  const parsed = parseSingleEntryZip(calls[1].bytes);
  assert.equal(parsed.entryName, 'index.html');
  assert.ok(parsed.data.equals(bytes));
  assert.deepEqual(warnings1, ['file_wrapped_in_zip']);

  // 2. Both calls fail -> throws and does not emit file_wrapped_in_zip
  let failCalls = 0;
  const warnings2: string[] = [];
  const mockBothFail: typeof uploadFile = async () => {
    failCalls++;
    throw new UnsupportedMediaTypeError();
  };
  await assert.rejects(
    () => uploadFileWithZipFallback('u-1', 'pg-1', rec, bytes, 'file', (k) => warnings2.push(k), mockBothFail),
    UnsupportedMediaTypeError,
  );
  assert.equal(failCalls, 2);
  assert.deepEqual(warnings2, []);

  // 3. Different error is NOT retried
  let otherCalls = 0;
  const warnings3: string[] = [];
  const mockOtherErr: typeof uploadFile = async () => {
    otherCalls++;
    throw new Error('disk full');
  };
  await assert.rejects(
    () => uploadFileWithZipFallback('u-1', 'pg-1', rec, bytes, 'file', (k) => warnings3.push(k), mockOtherErr),
    /disk full/,
  );
  assert.equal(otherCalls, 1);
  assert.deepEqual(warnings3, []);

  // 4. First call succeeds -> no retry, no warning
  let okCalls = 0;
  const warnings4: string[] = [];
  const mockOk: typeof uploadFile = async () => {
    okCalls++;
    return fakeStored;
  };
  const res4 = await uploadFileWithZipFallback('u-1', 'pg-1', rec, bytes, 'file', (k) => warnings4.push(k), mockOk);
  assert.equal(res4.id, 'stored-zip-1');
  assert.equal(okCalls, 1);
  assert.deepEqual(warnings4, []);
});
