import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appUserPrisma } from '../db.ts';
import { withIdentity } from '../middleware/auth.ts';
import { requirePageWriteAccess } from '../databases/page-access.ts';
import { audit, AUDIT_ACTIONS, type AuditContext } from '../audit.ts';
import { ALLOWED_FILE_EXTS, detectFile, sanitizeOriginalName, type FileKind } from './magic.ts';
import { workspaceStorageQuotaBytes, workspaceStorageUsed } from '../storage-used.ts';
import { DEFAULT_MAX_AUDIO_BYTES, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_VIDEO_BYTES } from '../limits.ts';

export { DEFAULT_MAX_AUDIO_BYTES, DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_VIDEO_BYTES };

export function maxBytesForKind(kind: FileKind): number {
  if (kind === 'video') return Number(process.env.VIDEO_MAX_BYTES ?? DEFAULT_MAX_VIDEO_BYTES);
  if (kind === 'audio') return Number(process.env.AUDIO_MAX_BYTES ?? DEFAULT_MAX_AUDIO_BYTES);
  return Number(process.env.FILE_MAX_BYTES ?? DEFAULT_MAX_FILE_BYTES);
}

export function maxUploadRouteBodyBytes(): number {
  return Math.max(
    maxBytesForKind('video'),
    maxBytesForKind('audio'),
    maxBytesForKind('file'),
  ) + 64 * 1024;
}

export class UnsupportedMediaTypeError extends Error {
  constructor() {
    super('unsupported media type');
  }
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super('file too large');
  }
}

export class QuotaExceededError extends Error {
  constructor() {
    super('workspace storage quota exceeded');
  }
}

export class StorageFullError extends Error {
  constructor() {
    super('server storage full');
  }
}

export class FileWriteError extends Error {
  constructor(cause?: unknown) {
    super('file could not be stored', { cause });
  }
}

export function fileDir(): string {
  const dir = process.env.FILE_DIR ?? './data/files';
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function filePath(row: { id: string; ext: string }): string {
  if (!UUID_RE.test(row.id) || !ALLOWED_FILE_EXTS.has(row.ext)) {
    throw new Error('invalid file row');
  }
  const dir = fileDir();
  const result = path.join(dir, `${row.id}.${row.ext}`);
  const resolvedBase = path.resolve(dir);
  if (!path.resolve(result).startsWith(resolvedBase + path.sep)) {
    throw new Error('invalid file row');
  }
  return result;
}

export interface StoredFile {
  id: string;
  workspaceId: string;
  pageId: string;
  kind: FileKind;
  originalName: string;
  mime: string;
  ext: string;
  sizeBytes: number;
  sha256: string;
}

interface FileRowDb {
  id: string;
  workspace_id: string;
  page_id: string;
  kind: string;
  original_name: string;
  mime: string;
  ext: string;
  size_bytes: number;
  sha256: string;
  created_by: string;
  created_at: Date;
}

function mapFileRow(r: FileRowDb): StoredFile {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    pageId: r.page_id,
    kind: r.kind as FileKind,
    originalName: r.original_name,
    mime: r.mime,
    ext: r.ext,
    sizeBytes: Number(r.size_bytes),
    sha256: r.sha256,
  };
}

export async function uploadFile(
  userId: string,
  pageId: string,
  input: {
    bytes: Buffer;
    filename?: string | null;
    claimedMime?: string | null;
    preferredKind?: string | null;
  },
  auditCtx?: AuditContext,
): Promise<StoredFile> {
  await withIdentity(userId, async (tx) => {
    await requirePageWriteAccess(tx, userId, pageId);
  });

  const detected = detectFile(input.bytes, {
    filename: input.filename,
    claimedMime: input.claimedMime,
    preferredKind: input.preferredKind,
  });
  if (!detected) throw new UnsupportedMediaTypeError();

  if (input.bytes.length > maxBytesForKind(detected.kind)) {
    throw new PayloadTooLargeError();
  }

  const originalName = sanitizeOriginalName(input.filename);
  const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', input.bytes)).toString('hex');

  let createdPath: string | null = null;
  try {
    return await withIdentity(userId, async (tx) => {
      const page = await requirePageWriteAccess(tx, userId, pageId);

      // Share the same workspace advisory lock key as images so combined storage quota is serialized.
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${page.workspaceId}, 0))) AS l`;
      await requirePageWriteAccess(tx, userId, pageId); // the page may be gone since this began to wait
      const used = await workspaceStorageUsed(tx, page.workspaceId);
      if (used.imageBytes + used.fileBytes + input.bytes.length > workspaceStorageQuotaBytes()) {
        throw new QuotaExceededError();
      }

      const id = crypto.randomUUID();
      const targetPath = filePath({ id, ext: detected.ext });
      try {
        await fs.promises.writeFile(targetPath, input.bytes, { flag: 'wx' });
        createdPath = targetPath;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') {
          await fs.promises.unlink(targetPath).catch(() => {});
        }
        if (code === 'ENOSPC' || code === 'EDQUOT') {
          throw new StorageFullError();
        }
        throw new FileWriteError(e);
      }

      const inserted = await tx.$queryRaw<FileRowDb[]>`
        INSERT INTO public.files (id, workspace_id, page_id, kind, original_name, mime, ext, size_bytes, sha256, created_by)
        VALUES (${id}, ${page.workspaceId}, ${page.id}, ${detected.kind}, ${originalName}, ${detected.mime}, ${detected.ext}, ${input.bytes.length}, ${sha256}, ${userId})
        RETURNING *
      `;
      const row = mapFileRow(inserted[0]);

      await audit(
        {
          workspaceId: row.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.FILE_UPLOAD,
          targetType: 'file',
          targetId: row.id,
          ip: auditCtx?.ip ?? null,
          requestId: auditCtx?.requestId ?? null,
          meta: { pageId: row.pageId, kind: row.kind, mime: row.mime, sizeBytes: row.sizeBytes },
        },
        tx,
        { strict: true },
      );

      return row;
    });
  } catch (e) {
    if (createdPath) {
      await fs.promises.unlink(createdPath).catch(() => {});
    }
    throw e;
  }
}

export async function getFileRow(userId: string, fileId: string): Promise<StoredFile | null> {
  return withIdentity(userId, async (tx) => {
    const rows = await tx.$queryRaw<FileRowDb[]>`
      SELECT * FROM public.files WHERE id = ${fileId} LIMIT 1
    `;
    return rows[0] ? mapFileRow(rows[0]) : null;
  });
}

export async function getSharedFileRow(token: string, fileId: string): Promise<StoredFile | null> {
  const rows = await appUserPrisma.$queryRaw<FileRowDb[]>`
    SELECT * FROM public.share_get_file(${token}, ${fileId})
  `;
  if (rows.length === 0 || rows[0].id == null) return null;
  return mapFileRow(rows[0]);
}

const STREAM_TOKEN_TTL_MS = 10 * 60 * 1000;
const STREAM_KEY_LABEL = 'jotbury-file-stream-v1';

function getJwtSecret(): string {
  const s = process.env.JWT_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === 'test') return 'test-only-secret-not-for-production';
  throw new Error('JWT_SECRET is not set');
}

function streamSigningKey(): Buffer {
  return crypto.createHmac('sha256', getJwtSecret()).update(STREAM_KEY_LABEL).digest();
}

export function signFileStreamToken(
  userId: string,
  fileId: string,
  ttlMs = STREAM_TOKEN_TTL_MS,
): { token: string; expiresAt: string } {
  const exp = Date.now() + ttlMs;
  const payloadB64 = Buffer.from(`${userId}.${fileId}.${exp}`, 'utf8').toString('base64url');
  const sigB64 = crypto.createHmac('sha256', streamSigningKey()).update(payloadB64).digest('base64url');
  return {
    token: `${payloadB64}.${sigB64}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function verifyFileStreamToken(
  token: string,
  expectedFileId: string,
  nowMs = Date.now(),
): { userId: string; fileId: string; exp: number } | null {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1 || token.indexOf('.', dot + 1) !== -1) {
    return null;
  }
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);

  const expectedSig = crypto.createHmac('sha256', streamSigningKey()).update(payloadB64).digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  let payloadStr: string;
  try {
    payloadStr = Buffer.from(payloadB64, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const parts = payloadStr.split('.');
  if (parts.length !== 3) return null;
  const [userId, fileId, expStr] = parts;
  if (!userId || fileId !== expectedFileId) return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= nowMs) return null;
  return { userId, fileId, exp };
}

const DEFAULT_ORPHAN_MAX_AGE_MS = 60 * 60 * 1000;
const DISK_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-z0-9]+)$/i;

/**
 * Sweep $FILE_DIR for files on disk that have no corresponding row in `public.files`
 * and are older than `maxAgeMs` (default 1 hour). Rows whose file is missing on disk
 * are left alone; subdirectories (like `previews/`) are skipped.
 */
export async function sweepOrphanFiles(
  opts: { maxAgeMs?: number; nowMs?: number } = {},
): Promise<{ scanned: number; removed: number }> {
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_ORPHAN_MAX_AGE_MS;
  const nowMs = opts.nowMs ?? Date.now();
  const dir = fileDir();

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return { scanned: 0, removed: 0 };
  }

  const candidates: Array<{ id: string; fullPath: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = DISK_FILE_RE.exec(entry.name);
    if (!m) continue;
    const id = m[1];
    const ext = m[2].toLowerCase();
    if (!ALLOWED_FILE_EXTS.has(ext)) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      const st = await fs.promises.stat(fullPath);
      if (nowMs - st.mtimeMs < maxAgeMs) continue;
      candidates.push({ id, fullPath });
    } catch {
      // File disappeared between readdir and stat; skip.
    }
  }

  if (candidates.length === 0) {
    return { scanned: 0, removed: 0 };
  }

  const existingIds = new Set<string>();
  const BATCH = 500;
  for (let i = 0; i < candidates.length; i += BATCH) {
    const batchIds = candidates.slice(i, i + BATCH).map((c) => c.id);
    const rows = await appUserPrisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM public.existing_file_ids(${batchIds})
    `;
    for (const r of rows) {
      existingIds.add(r.id);
    }
  }

  let removed = 0;
  for (const c of candidates) {
    if (existingIds.has(c.id)) continue;
    try {
      await fs.promises.unlink(c.fullPath);
      removed += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  return { scanned: candidates.length, removed };
}
