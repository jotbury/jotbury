import type { Prisma } from '@prisma/client';
import { logWarn } from './log.ts';
import { ForbiddenError } from './permissions.ts';

const DEFAULT_WORKSPACE_STORAGE_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;

/** The limit for the images and files of a workspace together. Images also have one of their own (images/service.ts). */
export function workspaceStorageQuotaBytes(): number {
  return Number(process.env.WORKSPACE_STORAGE_QUOTA_BYTES ?? DEFAULT_WORKSPACE_STORAGE_QUOTA_BYTES);
}

interface StorageUsedRow {
  image_bytes: bigint;
  file_bytes: bigint;
}

/**
 * Bytes stored in the whole workspace, including on pages the caller cannot read (rls.sql, block 32). For checking a
 * limit only: never put these numbers in a response, they include pages the caller must not learn about.
 */
export async function workspaceStorageUsed(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<{ imageBytes: number; fileBytes: number }> {
  // The app can start a few minutes before rls.sql is applied. Asked first, because a call to a function that is not
  // there would abort the caller's transaction. Until then the total is what it used to be: what the caller can read.
  const [{ ready }] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regprocedure('public.workspace_storage_used(text)') IS NOT NULL AS ready`;
  if (!ready) logWarn({ msg: 'workspace_storage_used is missing: apply prisma/rls.sql' });
  const rows = ready
    ? await tx.$queryRaw<StorageUsedRow[]>`SELECT image_bytes, file_bytes FROM public.workspace_storage_used(${workspaceId})`
    : await tx.$queryRaw<StorageUsedRow[]>`
        SELECT COALESCE((SELECT sum(size_bytes) FROM public.images WHERE workspace_id = ${workspaceId}), 0)::bigint AS image_bytes,
               COALESCE((SELECT sum(size_bytes) FROM public.files WHERE workspace_id = ${workspaceId}), 0)::bigint AS file_bytes`;
  // No row: not a member (any more). Never read as "nothing stored".
  if (rows.length === 0) throw new ForbiddenError();
  return { imageBytes: Number(rows[0].image_bytes), fileBytes: Number(rows[0].file_bytes) };
}
