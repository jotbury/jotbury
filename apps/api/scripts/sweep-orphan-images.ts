/**
 * Jotbury — orphan image sweep, expired trash purge, and version retention CLI.
 *
 * SECURITY / PRIVILEGE NOTE:
 *   Reads `SWEEP_DATABASE_URL`, which MUST connect as a privileged database role
 *   (table owner / superuser) — NEVER the runtime app role (`app_user` / `notion_test_user`).
 *   Under Postgres RLS the app role sees zero rows without a user context, which would
 *   make every stored image look orphaned.
 *
 * Usage:
 *   SWEEP_DATABASE_URL=... IMAGE_DIR=./data/images node apps/api/scripts/sweep-orphan-images.ts
 *   SWEEP_DATABASE_URL=... IMAGE_DIR=./data/images node apps/api/scripts/sweep-orphan-images.ts --apply
 *   SWEEP_DATABASE_URL=... IMAGE_DIR=./data/images node apps/api/scripts/sweep-orphan-images.ts --purge-trash
 *   SWEEP_DATABASE_URL=... IMAGE_DIR=./data/images node apps/api/scripts/sweep-orphan-images.ts --purge-trash --apply
 *   SWEEP_DATABASE_URL=... node apps/api/scripts/sweep-orphan-images.ts --prune-versions --apply
 *
 * Dry run is the default for all modes; nothing is deleted unless `--apply` is passed.
 * Prints counts and sample IDs only — never page titles, user names, or document content.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export const DEFAULT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const IMAGE_FILENAME_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|png|webp|gif)$/i;
const MAX_SAMPLE_IDS = 10;

export interface SweepOrphanOptions {
  imageDir: string;
  liveImageFiles: ReadonlySet<string>;
  orphanRowIds?: readonly string[];
  minAgeMs?: number;
  nowMs?: number;
  apply?: boolean;
  deleteOrphanRows?: (ids: string[]) => Promise<number>;
}

export interface SweepOrphanResult {
  dryRun: boolean;
  scannedFiles: number;
  keptRecentFiles: number;
  liveFiles: number;
  orphanFileIds: string[];
  deletedFileIds: string[];
  orphanRowIds: string[];
  deletedRowCount: number;
}

/**
 * Pure, unit-testable core of the orphan image sweep.
 *
 * - Scans `imageDir` for `<uuid>.<ext>` files.
 * - Keeps any file present in `liveImageFiles` (backed by a live DB row).
 * - Keeps any file whose mtime is younger than `minAgeMs` (default 24 hours).
 * - Unlinks orphan files and deletes orphan DB rows ONLY when `apply === true`.
 */
export async function sweepOrphanImages(opts: SweepOrphanOptions): Promise<SweepOrphanResult> {
  const minAgeMs = opts.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const nowMs = opts.nowMs ?? Date.now();
  const apply = opts.apply === true;
  const resolvedBase = path.resolve(opts.imageDir);

  let scannedFiles = 0;
  let keptRecentFiles = 0;
  let liveFiles = 0;
  const orphanFileIds: string[] = [];
  const orphanPaths: Array<{ id: string; fullPath: string }> = [];

  if (fs.existsSync(resolvedBase)) {
    const entries = await fs.promises.readdir(resolvedBase, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = IMAGE_FILENAME_RE.exec(entry.name);
      if (!match) continue;
      scannedFiles++;

      const fileId = match[1];
      if (opts.liveImageFiles.has(entry.name)) {
        liveFiles++;
        continue;
      }

      const fullPath = path.resolve(resolvedBase, entry.name);
      if (!fullPath.startsWith(resolvedBase + path.sep)) continue;

      const stat = await fs.promises.stat(fullPath);
      if (nowMs - stat.mtimeMs < minAgeMs) {
        keptRecentFiles++;
        continue;
      }

      orphanFileIds.push(fileId);
      orphanPaths.push({ id: fileId, fullPath });
    }
  }

  const orphanRowIds = [...(opts.orphanRowIds ?? [])];
  const deletedFileIds: string[] = [];
  let deletedRowCount = 0;

  if (apply) {
    for (const item of orphanPaths) {
      try {
        await fs.promises.unlink(item.fullPath);
        deletedFileIds.push(item.id);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') {
          console.error(JSON.stringify({ msg: 'orphan unlink failed', imageId: item.id, code: code ?? 'UNKNOWN' }));
        }
      }
    }
    if (orphanRowIds.length > 0 && opts.deleteOrphanRows) {
      deletedRowCount = await opts.deleteOrphanRows(orphanRowIds);
    }
  }

  return {
    dryRun: !apply,
    scannedFiles,
    keptRecentFiles,
    liveFiles,
    orphanFileIds,
    deletedFileIds,
    orphanRowIds,
    deletedRowCount,
  };
}

export async function runPurgeTrash(client: pg.Client, imageDir: string, apply: boolean) {
  const expired = await client.query<{ id: string }>(
    `SELECT id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < now() - interval '30 days' ORDER BY deleted_at ASC`,
  );
  const pageIds = expired.rows.map((r) => r.id);

  let deletedPages = 0;
  let deletedImages = 0;
  let prunedVersions = 0;

  if (apply && pageIds.length > 0) {
    // One transaction: lock the pages that are still expired, read their images, delete them, commit. Only then are
    // files unlinked, and only those of pages this DELETE removed. A page restored (or re-trashed) after the list
    // above is left out by the re-checked predicate, so its image rows stay and so do its files (audit run-7).
    let imgs: { rows: Array<{ id: string; ext: string }> };
    await client.query('BEGIN');
    try {
      const locked = await client.query<{ id: string }>(
        `SELECT p.id FROM pages p
          WHERE p.id = ANY($1::text[]) AND p.deleted_at IS NOT NULL AND p.deleted_at < now() - interval '30 days'
          ORDER BY public.page_lock_key(p.database_id, p.id) COLLATE "C"
          FOR NO KEY UPDATE OF p`,
        [pageIds],
      );
      const lockedIds = locked.rows.map((r) => r.id);
      imgs = await client.query<{ id: string; ext: string }>(
        `SELECT id, ext FROM images WHERE page_id = ANY($1::text[])`,
        [lockedIds],
      );
      const delRes = await client.query(`DELETE FROM pages WHERE id = ANY($1::text[])`, [lockedIds]);
      deletedPages = delRes.rowCount ?? 0;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }

    const resolvedBase = path.resolve(imageDir);
    for (const img of imgs.rows) {
      const name = `${img.id}.${img.ext}`;
      if (!IMAGE_FILENAME_RE.test(name)) continue;
      const fullPath = path.resolve(resolvedBase, name);
      if (!fullPath.startsWith(resolvedBase + path.sep)) continue;
      try {
        await fs.promises.unlink(fullPath);
        deletedImages++;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') {
          console.error(JSON.stringify({ msg: 'trash image unlink failed', imageId: img.id, code: code ?? 'UNKNOWN' }));
        }
      }
    }

    const pruneRes = await client.query<{ prune_page_versions: number }>(`SELECT public.prune_page_versions()`);
    prunedVersions = Number(pruneRes.rows[0]?.prune_page_versions ?? 0);
  }

  console.log(
    JSON.stringify({
      mode: 'purge-trash',
      dryRun: !apply,
      expiredTrashCount: pageIds.length,
      samplePageIds: pageIds.slice(0, MAX_SAMPLE_IDS),
      deletedPages,
      deletedImages,
      prunedVersions,
    }),
  );
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has('--apply');
  const purgeTrash = args.has('--purge-trash');
  const pruneVersions = args.has('--prune-versions');

  const dbUrl = process.env.SWEEP_DATABASE_URL;
  if (!dbUrl) {
    console.error('SWEEP_DATABASE_URL is required (must be a privileged DB role, never the app role).');
    process.exit(1);
  }
  const imageDir = process.env.IMAGE_DIR ?? './data/images';

  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    if (purgeTrash) {
      await runPurgeTrash(client, imageDir, apply);
      return;
    }

    if (pruneVersions) {
      if (!apply) {
        console.log(JSON.stringify({ mode: 'prune-versions', dryRun: true, note: 'pass --apply to run prune_page_versions()' }));
        return;
      }
      const res = await client.query<{ prune_page_versions: number }>(`SELECT public.prune_page_versions()`);
      console.log(JSON.stringify({ mode: 'prune-versions', dryRun: false, prunedVersions: Number(res.rows[0]?.prune_page_versions ?? 0) }));
      return;
    }

    const liveRows = await client.query<{ id: string; ext: string }>(
      `SELECT i.id, i.ext FROM images i JOIN pages p ON p.id = i.page_id`,
    );
    const liveImageFiles = new Set<string>(liveRows.rows.map((r) => `${r.id}.${r.ext}`));

    const orphanRows = await client.query<{ id: string }>(
      `SELECT i.id FROM images i LEFT JOIN pages p ON p.id = i.page_id WHERE p.id IS NULL`,
    );

    const result = await sweepOrphanImages({
      imageDir,
      liveImageFiles,
      orphanRowIds: orphanRows.rows.map((r) => r.id),
      apply,
      deleteOrphanRows: async (ids) => {
        const del = await client.query(`DELETE FROM images WHERE id = ANY($1::text[])`, [ids]);
        return del.rowCount ?? 0;
      },
    });

    console.log(
      JSON.stringify({
        mode: 'orphan-images',
        dryRun: result.dryRun,
        scannedFiles: result.scannedFiles,
        liveFiles: result.liveFiles,
        keptRecentFiles: result.keptRecentFiles,
        orphanFileCount: result.orphanFileIds.length,
        sampleOrphanFileIds: result.orphanFileIds.slice(0, MAX_SAMPLE_IDS),
        deletedFileCount: result.deletedFileIds.length,
        orphanRowCount: result.orphanRowIds.length,
        sampleOrphanRowIds: result.orphanRowIds.slice(0, MAX_SAMPLE_IDS),
        deletedRowCount: result.deletedRowCount,
      }),
    );
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(JSON.stringify({ msg: 'sweep failed', code: (err as { code?: string })?.code ?? 'UNKNOWN' }));
    process.exit(1);
  });
}
