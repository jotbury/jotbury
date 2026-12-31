import * as Y from 'yjs';
import { InvalidDocumentError } from '../blocks/service.ts';
import { MAX_PAGE_BYTES } from '../page-size.ts';
import { docJsonToYDoc } from './seed.ts';

/**
 * Refuses a page that live editing could not keep. It opens a page over the limit empty and read-only, to everybody.
 * `content`: a page's document as sanitizeDocContent made it. A live document takes at most 1.45 times its JSON (single
 * letters in alternating formats, measured 2026-12-22), so one below half the limit fits and is not built.
 */
export function assertFitsLive(content: string): void {
  const size = Buffer.byteLength(content);
  if (size <= MAX_PAGE_BYTES / 2) return;
  if (size > MAX_PAGE_BYTES) throw new InvalidDocumentError();
  const live = docJsonToYDoc(JSON.parse(content));
  const liveSize = Y.encodeStateAsUpdate(live).byteLength;
  live.destroy();
  if (liveSize > MAX_PAGE_BYTES) throw new InvalidDocumentError();
}
