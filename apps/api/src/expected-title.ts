import { z } from 'zod';
import { commitPageTitle } from '@jotbury/shared';

/**
 * What the web app sends along when it tries once more to save a title or a name that could not be saved: what may be
 * stored at this moment. That is the title the person typed over, and whatever they sent since then, for the answer to
 * that can have been lost on the way. Not part of /v1.
 */
export const expectedTitlesSchema = z.array(z.string().max(500)).min(1).max(100).optional();

/** Somebody else has given another title meanwhile, and that one stays. The words are the web app's own for a failed save. */
export class TitleConflictError extends Error {
  readonly statusCode = 409;
  constructor() {
    super('Could not save that change. Please try again.');
  }
}

/** Call it with the title as it is stored once the page is locked, before the first write. */
export function checkStoredTitle(stored: string, expected: string[], title: string | undefined): void {
  const now = commitPageTitle(stored);
  if (now !== title && !expected.includes(now)) throw new TitleConflictError();
}
