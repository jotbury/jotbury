// Minimal multipart/form-data file-part extractor.
//
// Fastify hands the raw body to us as a Buffer (see the content-type parser in
// routes/images.ts) and we pull out the single uploaded file part by hand
// instead of adding a multipart dependency: the only thing this endpoint needs
// is the file bytes, and a small hand-rolled parser keeps the dependency and
// attack surface small. The returned bytes are verbatim — all validation
// (magic bytes, size cap) happens in the image service, and the uploaded
// filename is NEVER used for storage (no path traversal).

const CRLF = '\r\n';
const CRLF_BUF = Buffer.from(CRLF + CRLF);

function boundaryFrom(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) return null;
  const value = (m[1] ?? m[2]).trim();
  return value ? `--${value}` : null;
}

/**
 * Return the raw bytes of the first part that carries a filename, or null when
 * the body is not a well-formed multipart with a file part.
 */
export function extractFilePart(contentType: string | undefined, body: Buffer): Buffer | null {
  const boundary = boundaryFrom(contentType);
  if (!boundary) return null;
  const delim = Buffer.from(boundary);

  let index = body.indexOf(delim);
  if (index === -1) return null;

  for (;;) {
    // After `--boundary`: `--` is the closing delimiter, `\r\n` starts a part.
    let start = index + delim.length;
    const after = body.subarray(start, start + 2).toString('latin1');
    if (after === '--') return null; // closed before any file part
    if (after !== CRLF) return null; // malformed body
    start += 2;

    const next = body.indexOf(delim, start);
    if (next === -1) return null; // part never closed: malformed

    // A well-formed part ends with \r\n immediately before the next delimiter.
    let end = next;
    if (body.subarray(end - 2, end).toString('latin1') === CRLF) end -= 2;

    const part = body.subarray(start, end);
    const headerEnd = part.indexOf(CRLF_BUF);
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString('latin1').toLowerCase();
      if (headers.includes('filename="')) {
        return part.subarray(headerEnd + 4); // raw file bytes
      }
    }
    index = next;
  }
}
