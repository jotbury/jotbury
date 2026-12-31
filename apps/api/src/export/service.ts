import fs from 'node:fs';
import { Transform } from 'node:stream';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { docToHtml, docToMarkdown, ExportBudgetError, EXPORT_OUTPUT_BUDGET_BYTES, type PropertyType } from '@jotbury/shared';
import { withIdentity } from '../middleware/auth.ts';
import { NotFoundError, requireRole } from '../permissions.ts';
import { PAGE_ORDER } from '../ordering.ts';
import { imagePath } from '../images/service.ts';
import { databaseCsvChunks } from '../databases/csv.ts';
import type { DbPropertyRecord } from '../databases/values.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';

export const MAX_EXPORT_PAGES = 20_000;
/** The zip format this writer makes counts its entries in 16 bits: past this the archive would open as empty. */
export const MAX_EXPORT_ENTRIES = 65_535;
export const MAX_EXPORT_BYTES = 500 * 1024 * 1024; // 500 MB
/** One exported page (its Markdown or HTML text) may not exceed this: a page that renders larger is refused (413). */
export const MAX_EXPORT_PAGE_BYTES = EXPORT_OUTPUT_BUDGET_BYTES; // 20 MB
/** A Markdown page export with images: its text plus every unique referenced asset may not exceed this (refused with 413 before the ZIP is created). */
export const MAX_EXPORT_PAGE_ZIP_BYTES = 200 * 1024 * 1024; // 200 MB
export const MAX_HTML_SINGLE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_HTML_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

const PAGE_BLOCK_BATCH_SIZE = 50;
const ASSET_STREAM_CHUNK_BYTES = 64 * 1024;
const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
const HTML_DATA_URI_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export class ExportLimitError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/** Render one page; the renderers stop at the output budget (nothing larger is built), and the final size is checked too. */
export function limitPageOutput(render: () => string): string {
  let text: string;
  try {
    text = render();
  } catch (e) {
    if (e instanceof ExportBudgetError) throw new ExportLimitError('page export exceeds maximum size limit');
    throw e;
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_EXPORT_PAGE_BYTES) {
    throw new ExportLimitError('page export exceeds maximum size limit');
  }
  return text;
}

export function sanitizeFilename(raw: string | null | undefined, fallback = 'Untitled'): string {
  let cleaned = (raw ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80)
    .replace(/[\ud800-\udbff]$/, '') // the cut can halve an emoji; half of one becomes U+FFFD in the zip
    .replace(/[. ]+$/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback;
  }
  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned;
}

export function contentDispositionAttachment(filename: string, ext: string): string {
  const safe = sanitizeFilename(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'export';
  const utf8 = encodeURIComponent(`${safe}.${ext}`);
  return `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${utf8}`;
}

function parseDocJson(raw: string | null | undefined): unknown {
  if (!raw) return { type: 'doc', content: [] };
  try {
    return JSON.parse(raw);
  } catch {
    return { type: 'doc', content: [] };
  }
}

function collectReferencedImageIds(doc: unknown, out = new Set<string>(), depth = 0): Set<string> {
  if (!doc || typeof doc !== 'object' || depth > 128) return out;
  if (Array.isArray(doc)) {
    for (const item of doc) collectReferencedImageIds(item, out, depth + 1);
    return out;
  }
  const node = doc as { type?: unknown; attrs?: { imageId?: unknown }; content?: unknown };
  if (node.type === 'image' && typeof node.attrs?.imageId === 'string') {
    out.add(node.attrs.imageId);
  }
  if (Array.isArray(node.content)) {
    collectReferencedImageIds(node.content, out, depth + 1);
  }
  return out;
}

interface BackpressureZipStream {
  stream: Transform;
  writeChunk: (chunk: Uint8Array) => void;
  waitDrain: () => Promise<void>;
  markFinished: () => void;
}

function createBackpressureZipStream(onFlush?: () => Promise<void>): BackpressureZipStream {
  let needDrain = false;
  let zipFinished = false;
  let drainResolvers: Array<() => void> = [];

  const releaseDrain = () => {
    needDrain = false;
    const list = drainResolvers;
    drainResolvers = [];
    for (const r of list) r();
  };

  const stream = new Transform({
    transform(chunk, _enc, cb) {
      cb(null, chunk);
    },
    flush(cb) {
      if (!zipFinished || !onFlush) {
        cb();
        return;
      }
      onFlush()
        .then(() => cb())
        .catch((err) => {
          console.error('workspace export audit failed:', err);
          cb();
        });
    },
    destroy(err, cb) {
      releaseDrain();
      if (err) {
        console.error('export stream failed:', err.message);
      } else if (!zipFinished) {
        console.error('export stream aborted before completion');
      }
      cb(err);
    },
  });

  stream.on('drain', releaseDrain);
  stream.on('close', releaseDrain);
  stream.on('error', releaseDrain);

  return {
    stream,
    writeChunk(chunk: Uint8Array) {
      if (stream.destroyed) return;
      if (!stream.write(chunk)) {
        needDrain = true;
      }
    },
    waitDrain() {
      if (!needDrain || stream.destroyed) return Promise.resolve();
      return new Promise<void>((resolve) => drainResolvers.push(resolve));
    },
    markFinished() {
      zipFinished = true;
    },
  };
}

async function streamAssetIntoZip(
  zip: Zip,
  entryPath: string,
  diskPath: string,
  bp: BackpressureZipStream,
): Promise<void> {
  const file = new ZipPassThrough(entryPath);
  zip.add(file);
  const rs = fs.createReadStream(diskPath, { highWaterMark: ASSET_STREAM_CHUNK_BYTES });
  try {
    for await (const raw of rs) {
      if (bp.stream.destroyed) {
        rs.destroy();
        return;
      }
      const chunk = raw instanceof Uint8Array ? raw : Buffer.from(raw);
      file.push(chunk, false);
      await bp.waitDrain();
    }
    if (!bp.stream.destroyed) {
      file.push(new Uint8Array(0), true);
      await bp.waitDrain();
    }
  } catch (err) {
    rs.destroy();
    throw err;
  }
}

export interface PageExportResult {
  content: string | Transform;
  title: string;
  contentType: string;
  ext: string;
  csp?: string;
  incomplete?: boolean;
}

export async function exportPage(
  userId: string,
  pageId: string,
  format: 'md' | 'html',
): Promise<PageExportResult> {
  const data = await withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true, title: true },
    });
    if (!page) throw new NotFoundError();

    const [docBlock, images, workspacePages] = await Promise.all([
      tx.block.findFirst({
        where: { pageId: page.id, type: 'doc', deletedAt: null },
        select: { content: true },
      }),
      tx.image.findMany({
        where: { pageId: page.id },
        select: { id: true, ext: true, sizeBytes: true },
      }),
      tx.page.findMany({
        where: { workspaceId: page.workspaceId, deletedAt: null },
        select: { id: true, title: true },
      }),
    ]);

    return { page, docBlock, images, workspacePages };
  });

  const pageTitles: Record<string, string> = {};
  for (const p of data.workspacePages) {
    pageTitles[p.id] = p.title || 'Untitled';
  }

  const doc = parseDocJson(data.docBlock?.content);
  const title = data.page.title?.trim() || 'Untitled';
  const referencedIds = collectReferencedImageIds(doc);

  const imageById = new Map<string, { id: string; ext: string; sizeBytes: number }>();
  for (const img of data.images) {
    imageById.set(img.id, img);
  }

  if (referencedIds.size === 0) {
    if (format === 'html') {
      return {
        content: limitPageOutput(() => docToHtml(doc, { title, pageTitles })),
        title,
        contentType: 'text/html; charset=utf-8',
        ext: 'html',
        csp: "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'",
      };
    }
    return {
      content: limitPageOutput(() => docToMarkdown(doc, { title, pageTitles })),
      title,
      contentType: 'text/markdown; charset=utf-8',
      ext: 'md',
    };
  }

  if (format === 'html') {
    const imageDataUris: Record<string, string> = {};
    let embeddedTotal = 0;
    let incomplete = false;

    for (const imgId of referencedIds) {
      const img = imageById.get(imgId);
      if (!img) {
        incomplete = true;
        continue;
      }
      const mime = HTML_DATA_URI_MIMES[img.ext.toLowerCase()];
      if (!mime) {
        incomplete = true;
        continue;
      }
      let diskPath: string;
      try {
        diskPath = imagePath(img);
      } catch {
        incomplete = true;
        continue;
      }
      try {
        const stat = await fs.promises.stat(diskPath);
        if (
          !stat.isFile() ||
          stat.size > MAX_HTML_SINGLE_IMAGE_BYTES ||
          embeddedTotal + stat.size > MAX_HTML_TOTAL_IMAGE_BYTES
        ) {
          incomplete = true;
          continue;
        }
        const bytes = await fs.promises.readFile(diskPath);
        if (
          bytes.byteLength > MAX_HTML_SINGLE_IMAGE_BYTES ||
          embeddedTotal + bytes.byteLength > MAX_HTML_TOTAL_IMAGE_BYTES
        ) {
          incomplete = true;
          continue;
        }
        embeddedTotal += bytes.byteLength;
        imageDataUris[imgId] = `data:${mime};base64,${bytes.toString('base64')}`;
      } catch {
        incomplete = true;
      }
    }

    return {
      content: limitPageOutput(() => docToHtml(doc, { title, pageTitles, imageDataUris })),
      title,
      contentType: 'text/html; charset=utf-8',
      ext: 'html',
      csp: "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      incomplete,
    };
  }

  // format === 'md' with images -> return .zip containing page.md + assets/
  const imageExts: Record<string, string> = {};
  const missingImageIds = new Set<string>();
  const assetsToStream: Array<{ path: string; diskPath: string }> = [];
  let assetBytes = 0;

  for (const imgId of referencedIds) {
    const img = imageById.get(imgId);
    if (!img) {
      missingImageIds.add(imgId);
      continue;
    }
    let diskPath: string;
    try {
      diskPath = imagePath(img);
      const stat = await fs.promises.stat(diskPath);
      if (!stat.isFile()) {
        missingImageIds.add(imgId);
        continue;
      }
      imageExts[img.id] = img.ext;
      assetsToStream.push({ path: `assets/${img.id}.${img.ext}`, diskPath });
      assetBytes += stat.size; // referencedIds is a Set, so every asset is counted once
    } catch {
      missingImageIds.add(imgId);
    }
  }

  const md = limitPageOutput(() => docToMarkdown(doc, { title, pageTitles, imageExts, missingImageIds }));
  if (Buffer.byteLength(md, 'utf8') + assetBytes > MAX_EXPORT_PAGE_ZIP_BYTES) {
    throw new ExportLimitError('page export exceeds maximum size limit');
  }
  const bp = createBackpressureZipStream();
  const zip = new Zip((err, chunk, final) => {
    if (err) {
      bp.stream.destroy(err);
      return;
    }
    if (chunk && chunk.byteLength > 0) {
      bp.writeChunk(chunk);
    }
    if (final) {
      bp.markFinished();
      bp.stream.end();
    }
  });

  void (async () => {
    try {
      const mdEntry = new ZipDeflate('page.md', { level: 6 });
      zip.add(mdEntry);
      mdEntry.push(Buffer.from(md, 'utf8'), true);
      await bp.waitDrain();

      for (const asset of assetsToStream) {
        if (bp.stream.destroyed) return;
        await streamAssetIntoZip(zip, asset.path, asset.diskPath, bp);
      }
      if (!bp.stream.destroyed) {
        zip.end();
      }
    } catch (err) {
      bp.stream.destroy(err instanceof Error ? err : new Error('page export failed'));
    }
  })();

  return {
    content: bp.stream,
    title,
    contentType: 'application/zip',
    ext: 'zip',
    incomplete: missingImageIds.size > 0,
  };
}

interface ExportPageRow {
  id: string;
  parentId: string | null;
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

function buildPagePaths(pages: ExportPageRow[]): Map<string, string> {
  const byId = new Map<string, ExportPageRow>();
  for (const p of pages) byId.set(p.id, p);

  const childrenOf = new Map<string | null, ExportPageRow[]>();
  for (const p of pages) {
    const parentKey = p.parentId && byId.has(p.parentId) && p.parentId !== p.id ? p.parentId : null;
    const list = childrenOf.get(parentKey) ?? [];
    list.push(p);
    childrenOf.set(parentKey, list);
  }

  const paths = new Map<string, string>();
  const visited = new Set<string>();

  function walk(parentId: string | null, dirPrefix: string) {
    const siblings = childrenOf.get(parentId) ?? [];
    const usedNames = new Set<string>();
    if (parentId === null) {
      // Reserve top-level archive metadata/asset names so pages never collide with them.
      usedNames.add('assets');
      usedNames.add('databases');
      usedNames.add('export-info');
    }
    for (const p of siblings) {
      if (visited.has(p.id)) continue;
      visited.add(p.id);
      const base = sanitizeFilename(p.title, 'Untitled');
      let candidate = base;
      let n = 2;
      while (usedNames.has(candidate.toLowerCase())) {
        candidate = `${base} (${n++})`;
      }
      usedNames.add(candidate.toLowerCase());

      const mdPath = dirPrefix ? `${dirPrefix}/${candidate}.md` : `${candidate}.md`;
      paths.set(p.id, mdPath);

      const kids = childrenOf.get(p.id);
      if (kids && kids.length > 0) {
        const subDir = dirPrefix ? `${dirPrefix}/${candidate}` : candidate;
        walk(p.id, subDir);
      }
    }
  }

  walk(null, '');
  return paths;
}

export interface WorkspaceExportLimits {
  maxPages?: number;
  maxBytes?: number;
  maxEntries?: number;
}

export async function exportWorkspaceZip(
  userId: string,
  workspaceId: string,
  auditCtx?: AuditContext,
  limits: WorkspaceExportLimits = {},
): Promise<{ stream: Transform; workspaceName: string; incomplete: boolean }> {
  const maxPages = limits.maxPages ?? Number(process.env.EXPORT_MAX_PAGES ?? MAX_EXPORT_PAGES);
  const maxBytes = limits.maxBytes ?? Number(process.env.EXPORT_MAX_BYTES ?? MAX_EXPORT_BYTES);

  const data = await withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'members.manage');

    const workspace = await tx.workspace.findFirst({
      where: { id: workspaceId },
      select: { id: true, name: true },
    });
    if (!workspace) throw new NotFoundError();

    const pages = await tx.page.findMany({
      where: { workspaceId, deletedAt: null },
      orderBy: PAGE_ORDER,
      select: { id: true, parentId: true, databaseId: true, title: true, createdAt: true, updatedAt: true },
    });

    if (pages.length > maxPages) {
      throw new ExportLimitError(`workspace exceeds maximum exportable page count (${maxPages})`);
    }

    const databases = await tx.database.findMany({
      where: { workspaceId, page: { deletedAt: null } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      include: { properties: { orderBy: [{ position: 'asc' }, { id: 'asc' }] } },
    });

    const pageIds = pages.map((p) => p.id);
    const images =
      pageIds.length > 0
        ? await tx.image.findMany({
            where: { workspaceId, pageId: { in: pageIds } },
            select: { id: true, ext: true, sizeBytes: true },
          })
        : [];

    // Check DB-reported image bytes before touching disk or starting the stream.
    const seenDbImg = new Set<string>();
    let dbImageBytes = 0;
    for (const img of images) {
      if (seenDbImg.has(img.id)) continue;
      seenDbImg.add(img.id);
      dbImageBytes += Math.max(0, img.sizeBytes ?? 0);
      if (dbImageBytes > maxBytes) {
        throw new ExportLimitError('workspace export exceeds maximum size limit');
      }
    }

    return { workspace, pages, images, databases };
  });

  const usedDbNames = new Set<string>();
  const databaseEntries = data.databases.map((db) => {
    const base = sanitizeFilename(db.name, 'Untitled');
    let candidate = base;
    let n = 2;
    while (usedDbNames.has(candidate.toLowerCase())) {
      candidate = `${base} (${n++})`;
    }
    usedDbNames.add(candidate.toLowerCase());
    const properties: DbPropertyRecord[] = db.properties.map((p) => ({
      ...p,
      type: p.type as PropertyType,
    }));
    return {
      id: db.id,
      workspaceId: db.workspaceId,
      name: db.name,
      pageId: db.pageId,
      path: `databases/${candidate}.csv`,
      properties,
    };
  });

  const pageTitles: Record<string, string> = {};
  for (const p of data.pages) {
    pageTitles[p.id] = p.title || 'Untitled';
  }
  const pagePaths = buildPagePaths(data.pages);

  // Stat asset files on disk (without reading file contents) to detect missing/invalid assets
  // and enforce the byte cap before streaming starts.
  const assetFiles: Array<{ path: string; diskPath: string; size: number }> = [];
  const imageExts: Record<string, string> = {};
  const missingImageIds = new Set<string>();
  const missingAssetIds: string[] = [];
  const seenImages = new Set<string>();
  let totalBytes = 0;

  for (const img of data.images) {
    if (seenImages.has(img.id)) continue;
    seenImages.add(img.id);
    let diskPath: string;
    try {
      diskPath = imagePath(img);
    } catch {
      missingImageIds.add(img.id);
      missingAssetIds.push(img.id);
      continue;
    }
    try {
      const stat = await fs.promises.stat(diskPath);
      if (!stat.isFile()) {
        missingImageIds.add(img.id);
        missingAssetIds.push(img.id);
        continue;
      }
      totalBytes += stat.size;
      if (totalBytes > maxBytes) {
        throw new ExportLimitError('workspace export exceeds maximum size limit');
      }
      imageExts[img.id] = img.ext;
      assetFiles.push({
        path: `assets/${img.id}.${img.ext}`,
        diskPath,
        size: stat.size,
      });
    } catch (e) {
      if (e instanceof ExportLimitError) throw e;
      missingImageIds.add(img.id);
      missingAssetIds.push(img.id);
    }
  }

  const exportedAt = new Date().toISOString();
  const rlsScopeNotice =
    'This archive contains only the pages visible to the exporting user, and the databases on them. Private pages owned by other users, teamspaces the exporter has not joined, and deleted (trashed) pages are not included. Uploaded files other than images are not included.';

  const manifestJson = JSON.stringify(
    {
      workspaceId: data.workspace.id,
      workspaceName: data.workspace.name,
      exportedAt,
      scopeNote: rlsScopeNotice,
      pageCount: data.pages.length,
      databaseCount: databaseEntries.length,
      assetCount: assetFiles.length,
      missingAssets: missingAssetIds,
      pages: data.pages.map((p) => ({
        id: p.id,
        title: p.title,
        parentId: p.parentId,
        databaseId: p.databaseId,
        path: pagePaths.get(p.id) ?? `${p.id}.md`,
        createdAt: p.createdAt.toISOString(),
        updatedAt: p.updatedAt.toISOString(),
      })),
      databases: databaseEntries.map((db) => ({
        id: db.id,
        name: db.name,
        pageId: db.pageId,
        path: db.path,
        columns: db.properties.map((p) => p.name),
      })),
    },
    null,
    2,
  );

  const exportInfoLines = [
    '# Jotbury Workspace Export',
    '',
    `- **Workspace:** ${data.workspace.name} (${data.workspace.id})`,
    `- **Exported at:** ${exportedAt}`,
    `- **Pages exported:** ${data.pages.length}`,
    `- **Databases exported:** ${databaseEntries.length}`,
    `- **Assets exported:** ${assetFiles.length}`,
    `- **Missing assets:** ${missingAssetIds.length}`,
    '',
    '## Access scope',
    '',
    rlsScopeNotice,
    '',
  ];
  if (missingAssetIds.length > 0) {
    exportInfoLines.push('## Missing assets', '');
    for (const id of missingAssetIds) {
      exportInfoLines.push(`- ${id}`);
    }
    exportInfoLines.push('');
  }
  const exportInfoMd = exportInfoLines.join('\n');

  const readme = [
    'Jotbury Workspace Export',
    `Workspace: ${data.workspace.name} (${data.workspace.id})`,
    `Exported at: ${exportedAt}`,
    `Pages: ${data.pages.length}`,
    `Databases: ${databaseEntries.length}`,
    `Assets: ${assetFiles.length}`,
    `Missing assets: ${missingAssetIds.length}`,
    '',
    rlsScopeNotice,
    '',
    'Structure:',
    '- EXPORT-INFO.md: Export summary, access scope, and any missing asset IDs',
    '- *.md: Markdown documents mirroring the workspace page hierarchy',
    '- databases/: One CSV file per database, with the values of its columns',
    '- assets/: Image attachments referenced by the Markdown files',
    '- index.json: Page hierarchy manifest (ids, titles, parents, paths)',
    '',
  ].join('\n');

  const staticEntries: Array<{ path: string; bytes: Buffer }> = [
    { path: 'EXPORT-INFO.md', bytes: Buffer.from(exportInfoMd, 'utf8') },
    { path: 'index.json', bytes: Buffer.from(manifestJson, 'utf8') },
    { path: 'README.txt', bytes: Buffer.from(readme, 'utf8') },
  ];
  const maxEntries = limits.maxEntries ?? MAX_EXPORT_ENTRIES;
  if (staticEntries.length + data.pages.length + databaseEntries.length + assetFiles.length > maxEntries) {
    throw new ExportLimitError(`workspace exceeds maximum exportable file count (${maxEntries})`);
  }
  for (const entry of staticEntries) {
    totalBytes += entry.bytes.byteLength;
    if (totalBytes > maxBytes) {
      throw new ExportLimitError('workspace export exceeds maximum size limit');
    }
  }

  let finalTotalBytes = totalBytes;
  const bp = createBackpressureZipStream(async () => {
    await audit({
      workspaceId: data.workspace.id,
      actorUserId: userId,
      action: AUDIT_ACTIONS.WORKSPACE_EXPORT,
      targetType: 'workspace',
      targetId: data.workspace.id,
      ip: auditCtx?.ip ?? null,
      requestId: auditCtx?.requestId ?? null,
      tokenId: auditCtx?.tokenId ?? null,
      meta: {
        pageCount: data.pages.length,
        databaseCount: databaseEntries.length,
        imageCount: assetFiles.length,
        missingAssetCount: missingAssetIds.length,
        totalBytes: finalTotalBytes,
      },
    });
  });

  const zip = new Zip((err, chunk, final) => {
    if (err) {
      bp.stream.destroy(err);
      return;
    }
    if (chunk && chunk.byteLength > 0) {
      bp.writeChunk(chunk);
    }
    if (final) {
      bp.markFinished();
      bp.stream.end();
    }
  });

  // Stream metadata, pages (fetched in small batches, rendered one at a time), and assets incrementally.
  void (async () => {
    try {
      for (const entry of staticEntries) {
        if (bp.stream.destroyed) return;
        const file = new ZipDeflate(entry.path, { level: 6 });
        zip.add(file);
        file.push(entry.bytes, true);
        await bp.waitDrain();
      }

      for (let i = 0; i < data.pages.length; i += PAGE_BLOCK_BATCH_SIZE) {
        if (bp.stream.destroyed) return;
        const batch = data.pages.slice(i, i + PAGE_BLOCK_BATCH_SIZE);
        const batchIds = batch.map((p) => p.id);
        const blocks = await withIdentity(userId, (tx) =>
          tx.block.findMany({
            where: { workspaceId, type: 'doc', deletedAt: null, pageId: { in: batchIds } },
            select: { pageId: true, content: true },
          }),
        );
        const blockByPage = new Map<string, string | null>();
        for (const b of blocks) blockByPage.set(b.pageId, b.content);

        for (const p of batch) {
          if (bp.stream.destroyed) return;
          const mdPath = pagePaths.get(p.id) ?? `${p.id}.md`;
          const depth = mdPath.split('/').length - 1;
          const assetPrefix = depth > 0 ? `${'../'.repeat(depth)}assets/` : 'assets/';
          const doc = parseDocJson(blockByPage.get(p.id));
          const md = limitPageOutput(() =>
            docToMarkdown(doc, {
              title: p.title?.trim() || 'Untitled',
              pageTitles,
              pagePaths,
              currentPath: mdPath,
              imageExts,
              missingImageIds,
              assetPrefix,
            }),
          );
          const mdBytes = Buffer.from(md, 'utf8');
          finalTotalBytes += mdBytes.byteLength;
          if (finalTotalBytes > maxBytes) {
            throw new ExportLimitError('workspace export exceeds maximum size limit');
          }
          const file = new ZipDeflate(mdPath, { level: 6 });
          zip.add(file);
          file.push(mdBytes, true);
          await bp.waitDrain();
        }
      }

      for (const db of databaseEntries) {
        if (bp.stream.destroyed) return;
        const file = new ZipDeflate(db.path, { level: 6 });
        zip.add(file);
        for await (const chunk of databaseCsvChunks(userId, db)) {
          if (bp.stream.destroyed) return;
          const bytes = Buffer.from(chunk, 'utf8');
          finalTotalBytes += bytes.byteLength;
          if (finalTotalBytes > maxBytes) {
            throw new ExportLimitError('workspace export exceeds maximum size limit');
          }
          file.push(bytes, false);
          await bp.waitDrain();
        }
        if (bp.stream.destroyed) return;
        file.push(new Uint8Array(0), true);
        await bp.waitDrain();
      }

      for (const asset of assetFiles) {
        if (bp.stream.destroyed) return;
        await streamAssetIntoZip(zip, asset.path, asset.diskPath, bp);
      }

      if (!bp.stream.destroyed) {
        zip.end();
      }
    } catch (err) {
      bp.stream.destroy(err instanceof Error ? err : new Error('export failed'));
    }
  })();

  return {
    stream: bp.stream,
    workspaceName: data.workspace.name,
    incomplete: missingAssetIds.length > 0,
  };
}
