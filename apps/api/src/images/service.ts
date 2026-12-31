import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Prisma } from '@prisma/client';
import sharp from 'sharp';
import { withIdentity } from '../middleware/auth.ts';
import { requirePageWriteAccess } from '../databases/page-access.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';
import { workspaceStorageQuotaBytes, workspaceStorageUsed } from '../storage-used.ts';
import { MAX_UPLOAD_BYTES } from '../limits.ts';

// Keep sharp's libvips cache off and thread pool at 1 so concurrent uploads
// do not spike memory or monopolise CPU.
sharp.cache(false);
sharp.concurrency(1);

// Jotbury — page images (v1).
//
// Storage: local disk under $IMAGE_DIR (default ./data/images), filename
// <uuid>.<ext> where the uuid IS the image row's id — random, never
// user-supplied, so an uploaded filename can never steer the stored path
// (no traversal). The mime/ext come from MAGIC BYTES, never the extension;
// the allowlist is jpeg/png/gif/webp (no SVG — stored XSS). Serving is
// Bearer-authenticated (authenticated route) or share-token-scoped (public
// route, via the SECURITY DEFINER function in prisma/rls.sql), and every
// row is tenant-isolated by RLS.
//
// DEBT: no orphan-file sweep. A failed insert is cleaned up synchronously
// (the file is unlinked). But page deletion hard-deletes the page -> the FK
// cascade drops the image rows -> the files on disk are orphaned. That is the
// mainline leak (not UI-reachable today: the web app has no delete-page call),
// and reaping it is a recurring job that needs its own approval (JOBS.md + L3)
// before it exists.

// Two caps (owner decision 2026-11-19: modern photos are 12-20 MB, so a 5 MB upload cap rejected normal pictures):
// MAX_UPLOAD_BYTES is what the server will accept and decode. A 15 MB photo is accepted, shrunk to <= 2048px
// and stored at a few hundred KB. Stored-size limits: MAX_PROCESSED_BYTES for a re-encoded image (a lossless PNG
// photo can still be 5-10 MB at 2048px); MAX_IMAGE_BYTES for anything stored untouched (GIF, animated WebP).
export { MAX_UPLOAD_BYTES };
export const MAX_PROCESSED_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// Same longest-side limit as the browser's downscaleImage (apps/web/src/images.ts), so a photo the
// browser already shrank is not resized a second time.
export const MAX_IMAGE_DIMENSION = 2048;
// Per-workspace storage quota (DoS guard, review 2026-11-17): no single workspace can
// fill the server disk by uploading 5 MB images without bound. 1 GB is the default;
// IMAGE_QUOTA_BYTES overrides it (read at call time so tests can set it small).
export const DEFAULT_WORKSPACE_IMAGE_QUOTA_BYTES = 1024 * 1024 * 1024;
export function workspaceImageQuotaBytes(): number {
  return Number(process.env.IMAGE_QUOTA_BYTES ?? DEFAULT_WORKSPACE_IMAGE_QUOTA_BYTES);
}

export class UnsupportedMediaTypeError extends Error {
  constructor() {
    super('unsupported media type');
  }
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super('image too large');
  }
}

export class QuotaExceededError extends Error {
  constructor() {
    super('workspace image quota exceeded');
  }
}

export class StorageFullError extends Error {
  constructor() {
    super('server storage full');
  }
}

export class ImageBusyError extends Error {
  constructor() {
    super('image processing busy');
  }
}

export class ImageWriteError extends Error {
  constructor(cause?: unknown) {
    super('image could not be stored', { cause });
  }
}

// $IMAGE_DIR, default ./data/images (dev/tests). Created on demand.
export function imageDir(): string {
  const dir = process.env.IMAGE_DIR ?? './data/images';
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

interface Signature {
  mime: string;
  ext: string;
  match: (b: Buffer) => boolean;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87 = Buffer.from('GIF87a', 'ascii');
const GIF89 = Buffer.from('GIF89a', 'ascii');
const RIFF = Buffer.from('RIFF', 'ascii');
const WEBP = Buffer.from('WEBP', 'ascii');

// Allowlist by MAGIC BYTES. The extension (and the client's claimed mime) are
// never trusted: a file named .png that contains HTML/SVG fails here -> 415.
const SIGNATURES: Signature[] = [
  {
    mime: 'image/jpeg',
    ext: 'jpg',
    match: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  { mime: 'image/png', ext: 'png', match: (b) => b.length >= 8 && b.subarray(0, 8).equals(PNG_SIG) },
  {
    mime: 'image/gif',
    ext: 'gif',
    match: (b) => b.length >= 6 && (b.subarray(0, 6).equals(GIF87) || b.subarray(0, 6).equals(GIF89)),
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    match: (b) => b.length >= 12 && b.subarray(0, 4).equals(RIFF) && b.subarray(8, 12).equals(WEBP),
  },
];

/** Detect the image type from the bytes. null = not an allowed image type. */
export function detectImage(bytes: Buffer): { mime: string; ext: string } | null {
  for (const sig of SIGNATURES) {
    if (sig.match(bytes)) return { mime: sig.mime, ext: sig.ext };
  }
  return null;
}

export interface StoredImage {
  id: string;
  workspaceId: string;
  pageId: string;
  mime: string;
  ext: string;
  sizeBytes: number;
  sha256: string;
}

const MAX_SHARP_CONCURRENCY = 2;
// Each waiting upload holds its request buffer (up to MAX_UPLOAD_BYTES) in memory, so the queue is
// capped; beyond it the request is refused at once (503) instead of piling up (review 2026-11-19).
// Worst case held in memory: (2 running + 4 waiting) x 25 MB = 150 MB.
const MAX_SHARP_QUEUE = 4;
let activeSharpJobs = 0;
const sharpWaiters: Array<() => void> = [];

async function withSharpSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeSharpJobs < MAX_SHARP_CONCURRENCY) {
    activeSharpJobs++;
  } else {
    if (sharpWaiters.length >= MAX_SHARP_QUEUE) throw new ImageBusyError();
    await new Promise<void>((resolve) => sharpWaiters.push(resolve));
  }
  try {
    return await fn();
  } finally {
    const next = sharpWaiters.shift();
    if (next) {
      next();
    } else {
      activeSharpJobs--;
    }
  }
}

async function processImageBytes(bytes: Buffer, mime: string): Promise<Buffer> {
  if (mime === 'image/gif') return bytes;

  return withSharpSlot(async () => {
    try {
      const meta = await sharp(bytes, { limitInputPixels: 50_000_000, failOn: 'error' }).metadata();
      if ((meta.pages ?? 1) > 1) return bytes;

      const pipeline = sharp(bytes, { limitInputPixels: 50_000_000, failOn: 'error' })
        .rotate()
        .resize({
          width: MAX_IMAGE_DIMENSION,
          height: MAX_IMAGE_DIMENSION,
          fit: 'inside',
          withoutEnlargement: true,
        });

      if (mime === 'image/jpeg') {
        return await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
      }
      if (mime === 'image/png') {
        return await pipeline.png({ compressionLevel: 9 }).toBuffer();
      }
      if (mime === 'image/webp') {
        return await pipeline.webp({ quality: 82 }).toBuffer();
      }
      return bytes;
    } catch {
      throw new UnsupportedMediaTypeError();
    }
  });
}

/**
 * Confirm the page exists via RLS (404) and caller has content.write (403).
 */
export async function assertCanWriteImages(userId: string, pageId: string): Promise<void> {
  await withIdentity(userId, async (tx) => {
    await requirePageWriteAccess(tx, userId, pageId);
  });
}

/**
 * Throws when `added` bytes of images do not fit in the workspace: its limit for images, and the one for images and
 * files together. Serializes concurrent uploads per workspace (files too: the same lock key) with a transaction-scoped
 * advisory lock, so two requests cannot both pass the check.
 */
async function assertSpaceForImages(tx: Prisma.TransactionClient, workspaceId: string, added: number): Promise<void> {
  // Select a constant FROM the lock call: pg_advisory_xact_lock returns void, which Prisma cannot deserialize.
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}, 0))) AS l`;
  const used = await workspaceStorageUsed(tx, workspaceId);
  if (used.imageBytes + added > workspaceImageQuotaBytes()) throw new QuotaExceededError();
  if (used.imageBytes + used.fileBytes + added > workspaceStorageQuotaBytes()) throw new QuotaExceededError();
}

/**
 * Store an uploaded image on a page.
 *
 * Order of checks: page (RLS -> NotFoundError/404) -> magic bytes (415) ->
 * incoming size (413) -> decode/downscale (415) -> quota (507) -> write.
 * CPU-heavy sharp work runs outside any DB transaction; the quota lock, disk
 * write, and row insert happen together in the second transaction, with outer
 * cleanup unlinking any written file on failure.
 */
export async function uploadImage(
  userId: string,
  pageId: string,
  bytes: Buffer,
  auditCtx?: AuditContext,
): Promise<StoredImage> {
  // (a) Confirm the page exists via RLS (404) and caller has content.write (403).
  await assertCanWriteImages(userId, pageId);

  // Magic-byte allowlist — never the extension.
  const detected = detectImage(bytes);
  if (!detected) throw new UnsupportedMediaTypeError();

  // Incoming size cap. Nothing is decoded or on disk yet, so a 413 leaves no file behind. A GIF is never
  // re-encoded, so it is stored as sent and keeps the stored-size limit on the upload itself.
  if (bytes.length > MAX_UPLOAD_BYTES) throw new PayloadTooLargeError();
  if (detected.mime === 'image/gif' && bytes.length > MAX_IMAGE_BYTES) throw new PayloadTooLargeError();

  // (b) Downscale/re-encode outside any DB transaction.
  const processed = await processImageBytes(bytes, detected.mime);
  // The STORED size cap applies to what is actually written: the untouched-bytes limit when nothing was
  // re-encoded (animated WebP), the processed limit otherwise (a lossless PNG can stay large after the
  // downscale). Still nothing on disk.
  const storedLimit = processed === bytes ? MAX_IMAGE_BYTES : MAX_PROCESSED_BYTES;
  if (processed.length > storedLimit) throw new PayloadTooLargeError();

  // (c) Re-resolve the page under RLS, take the per-workspace advisory lock, check quota
  // against the processed size, write the processed bytes, and insert the row.
  let createdPath: string | null = null;
  try {
    return await withIdentity(userId, async (tx) => {
      const page = await requirePageWriteAccess(tx, userId, pageId);

      await assertSpaceForImages(tx, page.workspaceId, processed.length);
      await requirePageWriteAccess(tx, userId, pageId); // the page may be gone since this began to wait for its turn

      // Random filename: the row's own uuid + detected ext.
      const id = crypto.randomUUID();
      const filePath = path.join(imageDir(), `${id}.${detected.ext}`);
      try {
        await fs.promises.writeFile(filePath, processed, { flag: 'wx' });
        createdPath = filePath;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') {
          await fs.promises.unlink(filePath).catch(() => {});
        }
        if (code === 'ENOSPC' || code === 'EDQUOT') {
          throw new StorageFullError();
        }
        console.error(`image write failed code=${code ?? 'UNKNOWN'} imageId=${id} pageId=${page.id}`);
        throw new ImageWriteError(e);
      }
      const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', processed)).toString('hex');
      const row = await tx.image.create({
        data: {
          id,
          workspaceId: page.workspaceId,
          pageId: page.id,
          mime: detected.mime,
          ext: detected.ext,
          sizeBytes: processed.length,
          sha256,
          createdBy: userId,
        },
      });
      await audit(
        {
          workspaceId: row.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.IMAGE_UPLOAD,
          targetType: 'image',
          targetId: row.id,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          meta: { pageId: row.pageId, mime: row.mime, sizeBytes: row.sizeBytes },
        },
        tx,
        { strict: true },
      );
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        pageId: row.pageId,
        mime: row.mime,
        ext: row.ext,
        sizeBytes: row.sizeBytes,
        sha256: row.sha256,
      };
    });
  } catch (e) {
    if (createdPath) {
      await fs.promises.unlink(createdPath).catch(() => {});
    }
    throw e;
  }
}

/** The caller's image row (RLS -> null when not in the caller's workspaces). */
export async function getImageRow(userId: string, imageId: string) {
  return withIdentity(userId, (tx) => tx.image.findFirst({ where: { id: imageId } }));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);

/** The on-disk path for a row. The filename is derived from the row (id.ext). */
export function imagePath(row: { id: string; ext: string }): string {
  if (!UUID_RE.test(row.id) || !ALLOWED_IMAGE_EXTS.has(row.ext)) {
    throw new Error('invalid image row');
  }
  const dir = imageDir();
  const result = path.join(dir, `${row.id}.${row.ext}`);
  const resolvedBase = path.resolve(dir);
  if (!path.resolve(result).startsWith(resolvedBase + path.sep)) {
    throw new Error('invalid image row');
  }
  return result;
}

export interface ImageCopyRequest {
  /** The image to copy (an image row of this workspace the caller can read). */
  imageId: string;
  /** The page that will own the copy. */
  pageId: string;
}

export function imageCopyKey(pageId: string, imageId: string): string {
  return `${pageId}:${imageId}`;
}

/**
 * Give each (target page, image) pair its own image row and file (audit run-7: a duplicate that reused the
 * source's image id lost its pictures when the source page was purged, because an image is owned by exactly one
 * page and is deleted with it). Ownership stays one page per image; the copy has a fresh id, the same
 * magic-byte-checked bytes and the same extension.
 *
 * Returns a map from `imageCopyKey(pageId, imageId)` to the new image id. A pair is left out when the image is not
 * one the caller can read in this workspace, or its file is gone, so the caller drops the reference. The copies
 * count against the workspace storage quota. Every file written is pushed onto `createdPaths` so the caller can
 * unlink them if the transaction rolls back (see `removeCopiedFiles`).
 */
export async function copyImagesToPages(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  userId: string,
  wanted: readonly ImageCopyRequest[],
  createdPaths: string[],
): Promise<Map<string, string>> {
  const copies = new Map<string, string>();
  if (wanted.length === 0) return copies;

  const sources = await tx.image.findMany({
    where: { id: { in: [...new Set(wanted.map((w) => w.imageId))] }, workspaceId },
  });
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const plan: Array<{ key: string; pageId: string; newId: string; source: (typeof sources)[number] }> = [];
  const seen = new Set<string>();
  for (const w of wanted) {
    const key = imageCopyKey(w.pageId, w.imageId);
    const source = sourceById.get(w.imageId);
    if (!source || seen.has(key)) continue;
    seen.add(key);
    plan.push({ key, pageId: w.pageId, newId: crypto.randomUUID(), source });
  }
  if (plan.length === 0) return copies;

  await assertSpaceForImages(tx, workspaceId, plan.reduce((sum, p) => sum + p.source.sizeBytes, 0));

  const rows: Prisma.ImageCreateManyInput[] = [];
  for (const p of plan) {
    const dest = imagePath({ id: p.newId, ext: p.source.ext });
    try {
      await fs.promises.copyFile(imagePath(p.source), dest, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue; // the source file is already gone: nothing to copy
      await fs.promises.unlink(dest).catch(() => {});
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new StorageFullError();
      throw new ImageWriteError(e);
    }
    createdPaths.push(dest);
    copies.set(p.key, p.newId);
    rows.push({
      id: p.newId,
      workspaceId,
      pageId: p.pageId,
      mime: p.source.mime,
      ext: p.source.ext,
      sizeBytes: p.source.sizeBytes,
      sha256: p.source.sha256,
      createdBy: userId,
    });
  }
  if (rows.length > 0) await tx.image.createMany({ data: rows });
  return copies;
}

/** Unlink copies written by `copyImagesToPages` when the surrounding transaction failed. */
export async function removeCopiedFiles(paths: readonly string[]): Promise<void> {
  for (const p of paths) await fs.promises.unlink(p).catch(() => {});
}
