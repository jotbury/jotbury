import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import { EMBED_FRAME_SRC_HOSTS } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { sanitizeDocContent } from '../src/blocks/service.ts';
import { ensureRls } from './helpers/rls.ts';

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  const mig = fs.readFileSync(
    new URL('../prisma/migrations/20261121030000_s4_files_and_link_previews/migration.sql', import.meta.url),
    'utf8',
  );
  const mig2 = fs.readFileSync(
    new URL('../prisma/migrations/20261121050000_link_preview_images/migration.sql', import.meta.url),
    'utf8',
  );
  await superC.query(mig);
  await superC.query(mig2);
  await ensureRls(superC);

  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('helmet CSP frame-src, img-src, and media-src enforce strict allowlists', async () => {
  const res = await app.inject({ method: 'GET', url: '/workspaces' });
  const csp = String(res.headers['content-security-policy'] ?? '');
  assert.ok(csp.length > 0, 'CSP header must be present');

  const frameMatch = /frame-src ([^;]+)/i.exec(csp);
  assert.ok(frameMatch, `frame-src directive missing in CSP: ${csp}`);
  const frameHosts = frameMatch[1].trim().split(/\s+/);
  assert.deepEqual(frameHosts, [...EMBED_FRAME_SRC_HOSTS]);
  assert.equal(frameMatch[1].includes('*'), false, 'frame-src must not contain wildcard');

  const imgMatch = /img-src ([^;]+)/i.exec(csp);
  assert.ok(imgMatch, `img-src directive missing in CSP: ${csp}`);
  assert.equal(imgMatch[1].includes('https:'), false, 'img-src must not allow blanket https:');
  assert.deepEqual(imgMatch[1].trim().split(/\s+/), ["'self'", 'data:', 'blob:']);

  const mediaMatch = /media-src ([^;]+)/i.exec(csp);
  assert.ok(mediaMatch, `media-src directive missing in CSP: ${csp}`);
  assert.deepEqual(mediaMatch[1].trim().split(/\s+/), ["'self'", 'blob:']);
});

test('document sanitizer validates video, audio, fileBlock, bookmark, embed, mathInline, and mathBlock', () => {
  const validId = crypto.randomUUID();
  const validPreviewImg = `/api/link-preview/image/${'a'.repeat(64)}`;
  const doc = {
    type: 'doc',
    content: [
      { type: 'video', attrs: { fileId: validId, caption: 'ok', evil: 1 } },
      { type: 'video', attrs: { fileId: 'not-a-uuid', caption: 'drop' } },
      { type: 'audio', attrs: { fileId: validId, caption: 'a'.repeat(600) } },
      { type: 'fileBlock', attrs: { fileId: validId, caption: 'doc' } },
      {
        type: 'bookmark',
        attrs: {
          url: 'https://example.com/post',
          title: 'Post',
          description: 'Desc',
          image: 'https://evil.example/x.png',
          siteName: 'Example',
        },
      },
      {
        type: 'bookmark',
        attrs: {
          url: 'https://example.com/post2',
          title: 'Post 2',
          description: 'Desc 2',
          image: validPreviewImg,
          siteName: 'Example',
        },
      },
      { type: 'bookmark', attrs: { url: 'javascript:alert(1)', title: 'Bad' } },
      { type: 'embed', attrs: { url: 'https://youtu.be/dQw4w9WgXcQ', provider: 'evil' } },
      { type: 'embed', attrs: { url: 'https://codepen.io/user/pen/abc', provider: 'codepen' } },
      { type: 'paragraph', content: [{ type: 'mathInline', attrs: { latex: 'x^2' } }] },
      { type: 'mathBlock', attrs: { latex: 'y'.repeat(2500) } },
    ],
  };

  const sanitized = JSON.parse(sanitizeDocContent('doc', JSON.stringify(doc))!) as {
    content: Array<{ type: string; attrs?: Record<string, unknown>; content?: Array<{ type: string; attrs?: Record<string, unknown> }> }>;
  };

  assert.equal(sanitized.content.length, 8);
  assert.deepEqual(sanitized.content[0], { type: 'video', attrs: { fileId: validId, caption: 'ok' } });
  assert.equal((sanitized.content[1].attrs?.caption as string).length, 500);
  assert.equal(sanitized.content[2].type, 'fileBlock');
  assert.equal(sanitized.content[3].type, 'bookmark');
  assert.equal(sanitized.content[3].attrs?.image, '');
  assert.equal(sanitized.content[4].type, 'bookmark');
  assert.equal(sanitized.content[4].attrs?.image, validPreviewImg);
  assert.deepEqual(sanitized.content[5], {
    type: 'embed',
    attrs: { url: 'https://youtu.be/dQw4w9WgXcQ', provider: 'youtube' },
  });
  assert.deepEqual(sanitized.content[6].content?.[0], { type: 'mathInline', attrs: { latex: 'x^2' } });
  assert.equal((sanitized.content[7].attrs?.latex as string).length, 2000);
});
