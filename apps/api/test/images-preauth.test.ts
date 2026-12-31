// Run-6 jotbury.upload.pre-auth-body-buffering: POST /pages/:pageId/images must refuse an unauthenticated or unauthorised
// client BEFORE the body is read. The client declares a 20 MB body, sends only a few hundred bytes and keeps the
// connection open; the refusal must arrive anyway. (Before the fix Fastify waited for the whole body first, so no
// response ever came while the body was incomplete.)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';

process.env.IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-images-preauth-'));

type App = ReturnType<typeof buildApp>;
let app: App;
let port: number;

before(async () => {
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as net.AddressInfo).port;
});

after(async () => {
  await app.close();
  await appAuthPrisma.$disconnect();
});

// Sends headers declaring a 20 MB multipart body plus 300 bytes of it, then waits for the response WITHOUT finishing the body.
function partialUpload(
  pagePath: string,
  token: string | null,
  kind: { type: string; declared: number; sent: string } = {
    type: 'multipart/form-data; boundary=zz',
    declared: 20 * 1024 * 1024,
    sent: '--zz\r\n'.padEnd(300, 'x'),
  },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    const guard = setTimeout(() => {
      sock.destroy();
      reject(new Error('no response while the body was still incomplete: the server is buffering the body first'));
    }, 5000);
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      if (m) {
        clearTimeout(guard);
        sock.destroy();
        resolve(Number(m[1]));
      }
    });
    sock.on('error', () => undefined);
    sock.write(
      `POST ${pagePath} HTTP/1.1\r\nHost: x\r\nContent-Type: ${kind.type}\r\n` +
        `Content-Length: ${kind.declared}\r\n${token ? `Authorization: Bearer ${token}\r\n` : ''}\r\n` +
        kind.sent,
    );
  });
}

test('unauthenticated upload is refused with 401 before the body is read', async () => {
  const status = await partialUpload('/pages/00000000-0000-4000-8000-000000000000/images', null);
  assert.equal(status, 401);
});

test('authenticated upload to a page the caller cannot see is refused with 404 before the body is read', async () => {
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `pre${Date.now().toString(36)}@example.com`, password: 'password123', name: 'Pre' },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken } = JSON.parse(reg.body) as { accessToken: string };
  const status = await partialUpload('/pages/00000000-0000-4000-8000-000000000000/images', accessToken);
  assert.equal(status, 404);
});

const JSON_PARTIAL = { type: 'application/json', declared: 4000, sent: '{"url":"http://e' };

test('from-url: unauthenticated request is refused with 401 before its JSON body is read', async () => {
  const status = await partialUpload('/pages/00000000-0000-4000-8000-000000000000/images/from-url', null, JSON_PARTIAL);
  assert.equal(status, 401);
});

test('from-url: authenticated request for a page the caller cannot see is refused with 404 before its JSON body is read', async () => {
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `pre2${Date.now().toString(36)}@example.com`, password: 'password123', name: 'Pre2' },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken } = JSON.parse(reg.body) as { accessToken: string };
  const status = await partialUpload('/pages/00000000-0000-4000-8000-000000000000/images/from-url', accessToken, JSON_PARTIAL);
  assert.equal(status, 404);
});
