import net from 'node:net';

export interface RecordedMessage {
  mailFrom: string;
  rcptTo: string[];
  raw: string;
  headers: Record<string, string>;
  body: string;
}

export interface FakeSmtpOptions {
  /** Accept TCP connections without sending the 220 greeting (simulates a hung server). */
  silent?: boolean;
  /** Reject AUTH commands with 535 (simulates bad credentials). */
  rejectAuth?: boolean;
}

export interface FakeSmtpServer {
  host: string;
  port: number;
  messages: RecordedMessage[];
  clear(): void;
  close(): Promise<void>;
}

/** Decode MIME quoted-printable text (handles soft line breaks and =XX UTF-8 escapes). */
export function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded[i];
    if (ch === '=' && i + 2 < unfolded.length && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else {
        const encoded = Buffer.from(ch, 'utf8');
        for (const b of encoded) bytes.push(b);
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseEnvelopeAddress(arg: string): string {
  const m = arg.match(/<([^>]*)>/);
  return (m ? m[1] : arg).trim();
}

function parseMessage(raw: string): { headers: Record<string, string>; body: string } {
  const sepIdx = raw.indexOf('\r\n\r\n');
  const headerPart = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
  const body = sepIdx === -1 ? '' : raw.slice(sepIdx + 4);
  const headers: Record<string, string> = {};

  // Unfold folded RFC 5322 headers (CRLF followed by space or tab).
  const unfolded = headerPart.replace(/\r\n[ \t]+/g, ' ');
  for (const line of unfolded.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }

  return { headers, body };
}

/**
 * Minimal local SMTP server for tests (127.0.0.1, ephemeral port).
 * Speaks EHLO/HELO, AUTH PLAIN/LOGIN, MAIL FROM, RCPT TO, DATA, RSET, NOOP, QUIT.
 * Never advertises STARTTLS.
 */
export async function startFakeSmtp(opts: FakeSmtpOptions = {}): Promise<FakeSmtpServer> {
  const messages: RecordedMessage[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');

    let buffer = '';
    let inData = false;
    let dataAccum = '';
    let authStage: 'none' | 'plain' | 'login_user' | 'login_pass' = 'none';
    let mailFrom = '';
    let rcptTo: string[] = [];

    const send = (line: string) => {
      if (!socket.destroyed) {
        socket.write(`${line}\r\n`);
      }
    };

    if (!opts.silent) {
      send('220 localhost ESMTP FakeSMTP');
    }

    const handleCommand = (line: string) => {
      if (authStage === 'plain') {
        authStage = 'none';
        send(opts.rejectAuth ? '535 5.7.8 Authentication failed' : '235 Authentication successful');
        return;
      }
      if (authStage === 'login_user') {
        authStage = 'login_pass';
        send('334 UGFzc3dvcmQ6');
        return;
      }
      if (authStage === 'login_pass') {
        authStage = 'none';
        send(opts.rejectAuth ? '535 5.7.8 Authentication failed' : '235 Authentication successful');
        return;
      }

      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        send('250-localhost');
        send('250-AUTH PLAIN LOGIN');
        send('250 OK');
      } else if (upper.startsWith('HELO')) {
        send('250 localhost');
      } else if (upper.startsWith('AUTH PLAIN')) {
        const rest = line.slice('AUTH PLAIN'.length).trim();
        if (rest.length > 0) {
          send(opts.rejectAuth ? '535 5.7.8 Authentication failed' : '235 Authentication successful');
        } else {
          authStage = 'plain';
          send('334 ');
        }
      } else if (upper.startsWith('AUTH LOGIN')) {
        authStage = 'login_user';
        send('334 VXNlcm5hbWU6');
      } else if (upper.startsWith('MAIL FROM:')) {
        mailFrom = parseEnvelopeAddress(line.slice('MAIL FROM:'.length));
        rcptTo = [];
        send('250 OK');
      } else if (upper.startsWith('RCPT TO:')) {
        rcptTo.push(parseEnvelopeAddress(line.slice('RCPT TO:'.length)));
        send('250 OK');
      } else if (upper === 'DATA') {
        inData = true;
        dataAccum = '';
        send('354 End data with <CR><LF>.<CR><LF>');
      } else if (upper === 'RSET') {
        mailFrom = '';
        rcptTo = [];
        send('250 OK');
      } else if (upper === 'NOOP') {
        send('250 OK');
      } else if (upper === 'QUIT') {
        send('221 Bye');
        socket.end();
      } else {
        send('500 Unrecognized command');
      }
    };

    socket.on('data', (chunk: string) => {
      if (opts.silent) return;
      buffer += chunk;

      while (buffer.length > 0) {
        if (inData) {
          dataAccum += buffer;
          buffer = '';

          if (dataAccum.startsWith('.\r\n')) {
            buffer = dataAccum.slice(3);
            const parsed = parseMessage('');
            messages.push({ mailFrom, rcptTo: [...rcptTo], raw: '', ...parsed });
            inData = false;
            dataAccum = '';
            mailFrom = '';
            rcptTo = [];
            send('250 OK: queued');
            continue;
          }

          const endIdx = dataAccum.indexOf('\r\n.\r\n');
          if (endIdx === -1) {
            break;
          }

          const rawBody = dataAccum
            .slice(0, endIdx)
            .replace(/^\.\./, '.')
            .replace(/\r\n\.\./g, '\r\n.');
          buffer = dataAccum.slice(endIdx + 5);
          const parsed = parseMessage(rawBody);
          messages.push({ mailFrom, rcptTo: [...rcptTo], raw: rawBody, ...parsed });
          inData = false;
          dataAccum = '';
          mailFrom = '';
          rcptTo = [];
          send('250 OK: queued');
          continue;
        }

        const crlf = buffer.indexOf('\r\n');
        if (crlf === -1) break;
        const line = buffer.slice(0, crlf);
        buffer = buffer.slice(crlf + 2);
        handleCommand(line);
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('failed to bind fake SMTP server');
  }

  return {
    host: '127.0.0.1',
    port: addr.port,
    messages,
    clear() {
      messages.length = 0;
    },
    async close() {
      for (const s of sockets) {
        s.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
