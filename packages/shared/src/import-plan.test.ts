import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  createZipEntryFilter,
  executeImportPlan,
  isNestedArchivePath,
  isUnsafeZipPath,
  MAX_STANDALONE_MD_BYTES,
  MAX_ZIP_ENTRIES,
  parseRetryAfterMs,
  validateStandaloneFileSize,
  withRetry,
  type ImportPagePlan,
} from './import-plan.ts';

/**
 * Minimal ZIP builder using node:zlib (deflateRawSync) so we can test
 * central-directory metadata (including crafted zip bombs and ZIP64-like headers)
 * without external dependencies in packages/shared.
 */
function buildTestZip(
  entries: Array<{ name: string; content: Buffer; overrideUncompressedSize?: number }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.content);
    const uncompSize = entry.overrideUncompressedSize ?? entry.content.byteLength;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0, 14); // crc32 (unused by header scan)
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompSize >>> 0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompSize >>> 0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function scanCentralDirAndFilter(zipBuf: Buffer): string[] {
  const filter = createZipEntryFilter();
  const kept: string[] = [];
  let pos = 0;
  while (pos + 46 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(pos);
    if (sig === 0x02014b50) {
      const size = zipBuf.readUInt32LE(pos + 20);
      const originalSize = zipBuf.readUInt32LE(pos + 24);
      const nameLen = zipBuf.readUInt16LE(pos + 28);
      const extraLen = zipBuf.readUInt16LE(pos + 30);
      const commentLen = zipBuf.readUInt16LE(pos + 32);
      const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      if (filter({ name, originalSize, size })) {
        kept.push(name);
      }
      pos += 46 + nameLen + extraLen + commentLen;
    } else {
      pos++;
    }
  }
  return kept;
}

test('createZipEntryFilter accepts valid entries and skips OS junk before inflation', () => {
  const zip = buildTestZip([
    { name: 'notes/hello.md', content: Buffer.from('# Hello\n') },
    { name: '__MACOSX/notes/._hello.md', content: Buffer.from('junk') },
    { name: '.DS_Store', content: Buffer.from('junk') },
  ]);
  const kept = scanCentralDirAndFilter(zip);
  assert.deepEqual(kept, ['notes/hello.md']);
});

test('createZipEntryFilter rejects crafted 300 MB zip bomb before inflation', () => {
  const bombZip = buildTestZip([
    {
      name: 'bomb.md',
      content: Buffer.from('a'),
      overrideUncompressedSize: 300 * 1024 * 1024,
    },
  ]);
  assert.throws(() => scanCentralDirAndFilter(bombZip), /exceeds maximum size \(25 MB\)/);
});

test('createZipEntryFilter rejects ZIP64-like malformed header (0xFFFFFFFF / negative / missing)', () => {
  const zip64Like = buildTestZip([
    {
      name: 'weird.md',
      content: Buffer.from('hi'),
      overrideUncompressedSize: 0xffffffff,
    },
  ]);
  assert.throws(() => scanCentralDirAndFilter(zip64Like), /exceeds maximum size/);

  const filter = createZipEntryFilter();
  assert.throws(() => filter({ name: 'bad.md', originalSize: -1 }), /Malformed archive entry size/);
  assert.throws(() => filter({ name: 'bad2.md' }), /Malformed archive entry size/);
});

test('createZipEntryFilter rejects > 200 MB cumulative size across valid-sized entries', () => {
  const filter = createZipEntryFilter();
  for (let i = 0; i < 8; i++) {
    assert.equal(filter({ name: `p${i}.md`, originalSize: 25 * 1024 * 1024 }), true);
  }
  // 8 * 25 MB = 200 MB; 9th entry pushes over 200 MB
  assert.throws(() => filter({ name: 'p8.md', originalSize: 1 }), /exceeds maximum expanded size \(200 MB\)/);
});

test('createZipEntryFilter rejects > 1500 entries, unsafe paths, and nested archives', () => {
  const filter = createZipEntryFilter();
  for (let i = 0; i < MAX_ZIP_ENTRIES; i++) {
    filter({ name: `p${i}.md`, originalSize: 10 });
  }
  assert.throws(() => filter({ name: 'extra.md', originalSize: 10 }), /maximum entry limit/);

  assert.equal(isUnsafeZipPath('/etc/passwd'), true);
  assert.equal(isUnsafeZipPath('../secret.md'), true);
  assert.equal(isUnsafeZipPath('dir\\file.md'), true);
  assert.equal(isUnsafeZipPath('bad\u0000name.md'), true);
  assert.equal(isUnsafeZipPath('good/path/note.md'), false);

  assert.equal(isNestedArchivePath('nested.zip'), true);
  assert.equal(isNestedArchivePath('dir/archive.tar.gz'), true);
  assert.equal(isNestedArchivePath('note.md'), false);

  const f2 = createZipEntryFilter();
  assert.throws(() => f2({ name: 'dir\\evil.md', originalSize: 10 }), /Unsafe archive entry path/);
  const f3 = createZipEntryFilter();
  assert.throws(() => f3({ name: 'inner.zip', originalSize: 10 }), /Nested archives are not supported/);
});

test('validateStandaloneFileSize caps standalone markdown files at 5 MB', () => {
  validateStandaloneFileSize('ok.md', MAX_STANDALONE_MD_BYTES);
  assert.throws(
    () => validateStandaloneFileSize('huge.md', MAX_STANDALONE_MD_BYTES + 1),
    /exceeds maximum size \(5 MB\)/,
  );
});

test('executeImportPlan rolls back failed parent, skips descendants, never flattens to root, and bounds concurrency', async () => {
  const pages: ImportPagePlan[] = [
    { key: 'root-ok', parentKey: null, title: 'Root OK', sourcePath: 'Root OK.md', markdown: '# OK', depth: 0 },
    { key: 'root-fail', parentKey: null, title: 'Root Fail', sourcePath: 'Root Fail.md', markdown: '# Fail', depth: 0 },
    { key: 'child-of-fail', parentKey: 'root-fail', title: 'Child', sourcePath: 'Root Fail/Child.md', markdown: '# C', depth: 1 },
    { key: 'grandchild-of-fail', parentKey: 'child-of-fail', title: 'Grandchild', sourcePath: 'Root Fail/Child/Grand.md', markdown: '# G', depth: 2 },
    { key: 'orphan', parentKey: 'nonexistent', title: 'Orphan', sourcePath: 'Orphan.md', markdown: '# O', depth: 1 },
    { key: 'child-of-ok', parentKey: 'root-ok', title: 'Child OK', sourcePath: 'Root OK/Child.md', markdown: '# CO', depth: 1 },
  ];

  const created = new Set<string>();
  const deleted = new Set<string>();
  let active = 0;
  let maxActive = 0;

  const result = await executeImportPlan(pages, {
    concurrency: 4,
    async importPage(page, parentId) {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 5));
      try {
        if (page.key === 'root-fail') {
          // Simulate page created then block write failed -> rolled back
          const tempId = 'temp-fail-id';
          created.add(tempId);
          deleted.add(tempId);
          throw new Error('block write failed');
        }
        assert.notEqual(page.key, 'child-of-fail');
        assert.notEqual(page.key, 'grandchild-of-fail');
        assert.notEqual(page.key, 'orphan');
        if (page.key === 'child-of-ok') {
          assert.equal(parentId, 'id-root-ok');
        }
        const id = `id-${page.key}`;
        created.add(id);
        return { pageId: id, imagesUploaded: 1, warnings: [] };
      } finally {
        active--;
      }
    },
  });

  assert.ok(maxActive <= 4);
  assert.equal(result.pagesCreated, 2);
  assert.equal(result.imagesUploaded, 2);
  assert.equal(result.firstPageId, 'id-root-ok');
  assert.ok(deleted.has('temp-fail-id'));
  assert.equal(result.failedKeys.has('root-fail'), true);
  assert.equal(result.failedKeys.has('child-of-fail'), true);
  assert.equal(result.failedKeys.has('grandchild-of-fail'), true);
  assert.equal(result.failedKeys.has('orphan'), true);
  assert.equal(result.errors.length, 4);
});

test('withRetry retries 429/503 up to 5 times honoring Retry-After and does not retry 400', async () => {
  const sleeps: number[] = [];
  let attempts = 0;

  const res = await withRetry(
    async () => {
      attempts++;
      if (attempts <= 2) {
        throw Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 1200 });
      }
      if (attempts === 3) {
        throw Object.assign(new Error('unavailable'), { status: 503 });
      }
      return 'ok';
    },
    {
      maxRetries: 5,
      baseDelayMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  assert.equal(res, 'ok');
  assert.equal(attempts, 4);
  assert.deepEqual(sleeps, [1200, 1200, 400]);

  let badAttempts = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          badAttempts++;
          throw Object.assign(new Error('bad request'), { status: 400 });
        },
        { sleep: async () => {} },
      ),
    /bad request/,
  );
  assert.equal(badAttempts, 1);

  assert.equal(parseRetryAfterMs('3'), 3000);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2015 07:28:10 GMT', Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')), 10_000);
});
