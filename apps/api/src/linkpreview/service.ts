import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { withIdentity } from '../middleware/auth.ts';
import { requireRole } from '../permissions.ts';
import { fileDir } from '../files/service.ts';
import { detectImage } from '../images/service.ts';
import { parseHeadMetadata } from './html.ts';
import { safeFetchHtml, safeFetchPreviewImage, validatePreviewUrl } from './ssrf.ts';

/** Expired cache rows removed per preview write: bounded so one request never does unbounded delete work. */
export const EXPIRED_PREVIEW_DELETE_BATCH = 100;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TOTAL_PREVIEW_BUDGET_MS = 5000;
const HASH_RE = /^[0-9a-f]{64}$/;
const PREVIEW_EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export function previewImageDir(): string {
  const dir = path.join(fileDir(), 'previews');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function previewImagePath(hash: string, ext: string): string {
  if (!HASH_RE.test(hash) || !(ext in PREVIEW_EXT_TO_MIME)) {
    throw new Error('invalid preview image');
  }
  const dir = previewImageDir();
  const target = path.join(dir, `${hash}.${ext}`);
  const resolvedBase = path.resolve(dir);
  if (!path.resolve(target).startsWith(resolvedBase + path.sep)) {
    throw new Error('invalid preview image');
  }
  return target;
}

export function findPreviewImageOnDisk(hash: string): { filePath: string; mime: string } | null {
  if (!HASH_RE.test(hash)) return null;
  for (const [ext, mime] of Object.entries(PREVIEW_EXT_TO_MIME)) {
    const p = previewImagePath(hash, ext);
    if (fs.existsSync(p)) return { filePath: p, mime };
  }
  return null;
}

export interface LinkPreviewResult {
  url: string;
  title: string;
  description: string;
  image: string;
  siteName: string;
  favicon: string;
  cached: boolean;
}

interface CacheRowDb {
  url_hash: string;
  url: string;
  title: string;
  description: string;
  image: string;
  image_hash: string | null;
  image_ext: string | null;
  site_name: string;
  favicon: string;
  expires_at: Date;
}

export function normalizePreviewUrl(rawUrl: string): string {
  const u = validatePreviewUrl(rawUrl);
  u.hash = '';
  return u.toString();
}

const DEFAULT_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_WS_IMAGES_PER_DAY = 200;
// Cache rows live one day; an image file two days past its last write cannot be referenced by a live row any more.
const PRUNE_AGE_MS = 2 * CACHE_TTL_MS;

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Bytes in the previews folder, kept up to date as files are added; null until first measured. */
let knownBytes: number | null = null;
/** New images stored per workspace per UTC day. In memory: a restart only gives a workspace a fresh allowance. */
const workspaceImageUse = new Map<string, { day: string; count: number }>();

export function resetLinkPreviewImageStateForTest(): void {
  knownBytes = null;
  workspaceImageUse.clear();
}

async function scanPreviewFolder(): Promise<Array<{ file: string; size: number; mtimeMs: number }>> {
  const dir = previewImageDir();
  const out: Array<{ file: string; size: number; mtimeMs: number }> = [];
  for (const file of await fs.promises.readdir(dir)) {
    try {
      const st = await fs.promises.stat(path.join(dir, file));
      if (st.isFile()) out.push({ file, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      /* removed while scanning */
    }
  }
  return out;
}

/** Deletes preview images not written for two days and returns the bytes that remain. */
async function pruneOldPreviewImages(): Promise<number> {
  const dir = previewImageDir();
  const cutoff = Date.now() - PRUNE_AGE_MS;
  let remaining = 0;
  for (const entry of await scanPreviewFolder()) {
    if (entry.mtimeMs < cutoff) {
      await fs.promises.rm(path.join(dir, entry.file), { force: true });
    } else {
      remaining += entry.size;
    }
  }
  return remaining;
}

/**
 * Decides whether one more preview image may be stored (audit WH-05): a workspace has a daily allowance of new
 * images and the folder has a byte cap shared by all tenants. When the cap is hit, old images are pruned first.
 */
async function reservePreviewImageSpace(workspaceId: string, size: number): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const use = workspaceImageUse.get(workspaceId);
  const today = use && use.day === day ? use : { day, count: 0 };
  if (today.count >= envNumber('LINK_PREVIEW_WS_IMAGES_PER_DAY', DEFAULT_WS_IMAGES_PER_DAY)) return false;

  const cap = envNumber('LINK_PREVIEW_CACHE_MAX_BYTES', DEFAULT_CACHE_MAX_BYTES);
  let used = knownBytes ?? (await scanPreviewFolder()).reduce((sum, e) => sum + e.size, 0);
  if (used + size > cap) {
    used = await pruneOldPreviewImages();
    if (used + size > cap) {
      knownBytes = used;
      return false;
    }
  }
  knownBytes = used + size;
  today.count += 1;
  workspaceImageUse.set(workspaceId, today);
  return true;
}

async function fetchAndStorePreviewImage(workspaceId: string, rawImageUrl: string, remainingMs: number): Promise<{
  image: string;
  imageHash: string | null;
  imageExt: string | null;
}> {
  if (!rawImageUrl || remainingMs <= 0) {
    return { image: '', imageHash: null, imageExt: null };
  }
  try {
    const bytes = await safeFetchPreviewImage(rawImageUrl, remainingMs);
    const detected = detectImage(bytes);
    if (!detected || !(detected.ext in PREVIEW_EXT_TO_MIME)) {
      return { image: '', imageHash: null, imageExt: null };
    }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const targetPath = previewImagePath(sha256, detected.ext);
    if (!fs.existsSync(targetPath)) {
      if (!(await reservePreviewImageSpace(workspaceId, bytes.length))) {
        return { image: '', imageHash: null, imageExt: null };
      }
      try {
        await fs.promises.writeFile(targetPath, bytes, { flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw err;
        }
      }
    }
    return {
      image: `/api/link-preview/image/${sha256}`,
      imageHash: sha256,
      imageExt: detected.ext,
    };
  } catch {
    return { image: '', imageHash: null, imageExt: null };
  }
}

/**
 * Retention for the shared cache table (run-6): the oldest expired rows, oldest first, through link_previews_expires_at_idx.
 * There is no scheduler in the API process to hang this on, so it rides the preview write path: every new row pays for
 * deleting up to EXPIRED_PREVIEW_DELETE_BATCH expired ones (candidates are locked with SKIP LOCKED and the outer delete re-checks
 * expires_at, so a row another request has just refreshed is never removed), which keeps the table bounded by the live window. Stored images
 * are shared by hash and are removed by the existing age/size prune of the image folder, not here.
 * The batch is chosen in a WITH, and so only once (MATERIALIZED). As a subquery of the DELETE, Postgres may choose it again for
 * every row: it then skips what it has just deleted and takes the next ones, until all expired rows are gone.
 */
export function deleteExpiredPreviewsSql(): Prisma.Sql {
  return Prisma.sql`
    WITH oldest AS MATERIALIZED (
      SELECT url_hash FROM public.link_previews
       WHERE expires_at < now()
       ORDER BY expires_at
       LIMIT ${EXPIRED_PREVIEW_DELETE_BATCH}
         FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.link_previews
     WHERE expires_at < now()
       AND url_hash IN (SELECT url_hash FROM oldest)
  `;
}

export async function getLinkPreview(
  userId: string,
  workspaceId: string,
  rawUrl: string,
): Promise<LinkPreviewResult> {
  // Editor+ role check in the target workspace (viewers/commenters get 403).
  await withIdentity(userId, async (tx) => {
    await requireRole(tx, userId, workspaceId, 'content.write');
  });

  const normalizedUrl = normalizePreviewUrl(rawUrl);
  // The cache is keyed per workspace: a shared key would let one tenant learn that another previewed a URL (audit WH-11).
  const urlHash = crypto.createHash('sha256').update(`${workspaceId}\n${normalizedUrl}`).digest('hex');

  const cached = await withIdentity(userId, async (tx) => {
    const rows = await tx.$queryRaw<CacheRowDb[]>`
      SELECT * FROM public.link_previews
       WHERE url_hash = ${urlHash}
         AND expires_at > (now() AT TIME ZONE 'UTC')
       LIMIT 1
    `;
    return rows[0] ?? null;
  });

  if (cached) {
    const cachedImage =
      cached.image_hash && HASH_RE.test(cached.image_hash)
        ? `/api/link-preview/image/${cached.image_hash}`
        : '';
    return {
      url: cached.url,
      title: cached.title,
      description: cached.description,
      image: cachedImage,
      siteName: cached.site_name,
      favicon: cached.favicon,
      cached: true,
    };
  }

  const deadline = Date.now() + TOTAL_PREVIEW_BUDGET_MS;
  const { finalUrl, html } = await safeFetchHtml(normalizedUrl, {
    timeoutMs: Math.max(1, deadline - Date.now()),
  });
  const meta = parseHeadMetadata(html, finalUrl);
  const storedImg = await fetchAndStorePreviewImage(workspaceId, meta.image, deadline - Date.now());
  const expiresAt = new Date(Date.now() + CACHE_TTL_MS);

  await withIdentity(userId, async (tx) => {
    await tx.$executeRaw(deleteExpiredPreviewsSql());
    await tx.$executeRaw`
      INSERT INTO public.link_previews (url_hash, url, title, description, image, image_hash, image_ext, site_name, favicon, fetched_at, expires_at)
      VALUES (${urlHash}, ${normalizedUrl}, ${meta.title}, ${meta.description}, ${storedImg.image}, ${storedImg.imageHash}, ${storedImg.imageExt}, ${meta.siteName}, ${meta.favicon}, (now() AT TIME ZONE 'UTC'), ${expiresAt})
      ON CONFLICT (url_hash) DO UPDATE
        SET url = EXCLUDED.url,
            title = EXCLUDED.title,
            description = EXCLUDED.description,
            image = EXCLUDED.image,
            image_hash = EXCLUDED.image_hash,
            image_ext = EXCLUDED.image_ext,
            site_name = EXCLUDED.site_name,
            favicon = EXCLUDED.favicon,
            fetched_at = EXCLUDED.fetched_at,
            expires_at = EXCLUDED.expires_at
    `;
  });

  return {
    url: normalizedUrl,
    title: meta.title,
    description: meta.description,
    image: storedImg.image,
    siteName: meta.siteName,
    favicon: meta.favicon,
    cached: false,
  };
}
