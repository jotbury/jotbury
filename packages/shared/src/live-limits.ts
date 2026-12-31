/**
 * What the live editing server takes in one message, and as a whole document. It closes the connection of a browser that
 * sends a larger message, and it takes no more edits of anybody while a document is over the limit.
 * The server has the same numbers in apps/api/src/collab/rooms.ts and validate.ts; apps/api/test/live-limits.test.ts
 * compares them.
 */
export const MAX_UPDATE_BYTES = 4 * 1024 * 1024;
export const MAX_YDOC_BYTES = 8 * 1024 * 1024;
/** The longest text up to the next change of style, in characters. The server refuses an edit that makes a longer one. */
export const MAX_PAGE_TEXT_LENGTH = 200_000;
