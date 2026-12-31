const CRLF = '\r\n';
const CRLF_BUF = Buffer.from(CRLF + CRLF);

function boundaryFrom(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) return null;
  const value = (m[1] ?? m[2]).trim();
  return value ? `--${value}` : null;
}

export interface MultipartFileData {
  bytes: Buffer;
  filename: string | null;
  claimedMime: string | null;
  kind: string | null;
}

/**
 * Extract the first file part (carrying a filename) and an optional `kind` text field
 * from a multipart/form-data buffer.
 */
export function extractMultipartFile(
  contentType: string | undefined,
  body: Buffer,
): MultipartFileData | null {
  const boundary = boundaryFrom(contentType);
  if (!boundary) return null;
  const delim = Buffer.from(boundary);

  let index = body.indexOf(delim);
  if (index === -1) return null;

  let fileBytes: Buffer | null = null;
  let filename: string | null = null;
  let claimedMime: string | null = null;
  let kind: string | null = null;

  for (;;) {
    let start = index + delim.length;
    const after = body.subarray(start, start + 2).toString('latin1');
    if (after === '--') break;
    if (after !== CRLF) return null;
    start += 2;

    const next = body.indexOf(delim, start);
    if (next === -1) return null;

    let end = next;
    if (body.subarray(end - 2, end).toString('latin1') === CRLF) end -= 2;

    const part = body.subarray(start, end);
    const headerEnd = part.indexOf(CRLF_BUF);
    if (headerEnd !== -1) {
      const headersRaw = part.subarray(0, headerEnd).toString('utf8');
      const partBody = part.subarray(headerEnd + 4);
      const dispLine = headersRaw
        .split(/\r\n/)
        .find((l) => l.toLowerCase().startsWith('content-disposition:'));
      const ctLine = headersRaw
        .split(/\r\n/)
        .find((l) => l.toLowerCase().startsWith('content-type:'));

      if (dispLine) {
        const fnMatch = /filename="([^"]*)"/i.exec(dispLine);
        const nameMatch = /\bname="([^"]*)"/i.exec(dispLine);
        if (fnMatch && fileBytes === null) {
          fileBytes = partBody;
          filename = fnMatch[1] ?? null;
          if (ctLine) {
            claimedMime = ctLine.slice(ctLine.indexOf(':') + 1).split(';')[0].trim().toLowerCase();
          }
        } else if (nameMatch?.[1] === 'kind' && kind === null) {
          kind = partBody.toString('utf8').trim();
        }
      }
    }
    index = next;
  }

  if (fileBytes === null) return null;
  return { bytes: fileBytes, filename, claimedMime, kind };
}
