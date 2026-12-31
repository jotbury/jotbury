/**
 * The largest page: as a live document (MAX_YDOC_BYTES in collab/rooms.ts) and as JSON (collab_materialise_doc in
 * prisma/rls.sql, which writes the page for live editing and for guests). A test holds the three together. This file
 * imports nothing, so everything that reads or writes a page can use it.
 */
export const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** How large a request may be, unless its route says otherwise. */
export const BODY_LIMIT = 1_000_000;

/**
 * For the routes that take a whole page: the largest page live editing can store must be storable over REST as well, or
 * its text is lost when the live connection fails and the browser saves it here instead. A page travels as a string inside
 * the request, where every quotation mark, backslash and line break of its JSON is escaped once more: it at most doubles.
 * Everything beside the page keeps the room it had.
 */
export const DOCUMENT_BODY_LIMIT = 2 * MAX_PAGE_BYTES + BODY_LIMIT;

/**
 * How many `[`, `{` and `,` a JSON text of a page can have outside its strings: at most one in 8 bytes, as in a row of
 * `{"type":"code"},`. Nothing under BODY_LIMIT reaches it.
 */
export const MAX_JSON_PARTS = MAX_PAGE_BYTES / 8;

/**
 * Whether JSON has more parts than a page can have. It is told the bytes piece by piece and builds nothing: 17 MB of
 * `[],` would take 2 GB of memory and stop the server for 3 seconds if they were parsed and checked (measured 2026-12-22),
 * and take 0.05 seconds here.
 */
export function partsCounter(): (bytes: Uint8Array) => boolean {
  let parts = 0;
  let inString = false;
  let escaped = false;
  return (bytes) => {
    for (const byte of bytes) {
      if (escaped) escaped = false;
      else if (byte === 0x22) inString = !inString;
      else if (inString) escaped = byte === 0x5c; // a backslash
      else if (byte === 0x2c || byte === 0x5b || byte === 0x7b) parts += 1; // , [ {
    }
    return parts > MAX_JSON_PARTS;
  };
}
