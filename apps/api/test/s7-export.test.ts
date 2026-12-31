// Jotbury — Stream S7 export (Markdown, HTML, workspace ZIP, access control, caps, rate limit, audit) tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { unzipSync } from 'fflate';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { AUDIT_ACTIONS } from '../src/audit.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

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

let superC: pg.Client;
let app: App;
let tempImageDir: string;
let origImageDir: string | undefined;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `s7-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `S7 ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    jwt: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

// 1x1 PNG bytes for real image upload & byte-for-byte export verification.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function buildMultipart(fieldName: string, filename: string, mime: string, data: Buffer) {
  const boundary = '----jotbury-s7-test-boundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([head, data, tail]),
  };
}

before(async () => {
  origImageDir = process.env.IMAGE_DIR;
  tempImageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-s7-images-'));
  process.env.IMAGE_DIR = tempImageDir;

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  if (origImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = origImageDir;
  if (tempImageDir) fs.rmSync(tempImageDir, { recursive: true, force: true });
});

test('GET /pages/:id/export renders md and html for all node types and enforces access control', async () => {
  const owner = await registerActor('page-owner');
  const viewer = await registerActor('page-viewer');
  const outsider = await registerActor('page-outsider');
  await inviteAndAccept(owner, owner.workspaceId, viewer, 'viewer');

  const pRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, title: 'Exportable Page' },
  });
  assert.equal(pRes.statusCode, 200);
  const page = JSON.parse(pRes.body) as { id: string };

  const childRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, title: 'Child Target', parentId: page.id },
  });
  assert.equal(childRes.statusCode, 200);
  const childPage = JSON.parse(childRes.body) as { id: string };

  const mp = buildMultipart('file', 'tiny.png', 'image/png', TINY_PNG);
  const imgRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/images`,
    headers: { ...auth(owner.jwt), 'content-type': mp.contentType },
    payload: mp.payload,
  });
  assert.equal(imgRes.statusCode, 200, imgRes.body);
  const uploaded = JSON.parse(imgRes.body) as { id: string };

  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Section' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Bold', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' and ' },
          { type: 'text', text: 'under', marks: [{ type: 'underline' }] },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
        ],
      },
      {
        type: 'taskList',
        content: [{ type: 'taskItem', attrs: { checked: true }, content: [{ type: 'text', text: 'Checked' }] }],
      },
      { type: 'callout', content: [{ type: 'text', text: 'Callout body' }] },
      {
        type: 'toggle',
        attrs: { open: true },
        content: [
          { type: 'toggleSummary', content: [{ type: 'text', text: 'Sum' }] },
          { type: 'toggleContent', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Inner' }] }] },
        ],
      },
      { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'console.log(1)' }] },
      { type: 'horizontalRule' },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'H1' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'C1' }] }] },
            ],
          },
        ],
      },
      { type: 'image', attrs: { imageId: uploaded.id, alt: 'Tiny' } },
      { type: 'pageLink', attrs: { pageId: childPage.id } },
    ],
  };

  const bRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId: page.id, type: 'doc', content: JSON.stringify(doc) },
  });
  assert.equal(bRes.statusCode, 200, bRes.body);

  // Viewer can export Markdown (page with images -> .zip containing page.md + assets/)
  const mdRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/export?format=md`,
    headers: auth(viewer.jwt),
  });
  assert.equal(mdRes.statusCode, 200);
  assert.equal(mdRes.headers['content-type'], 'application/zip');
  assert.equal(mdRes.headers['x-content-type-options'], 'nosniff');
  assert.match(String(mdRes.headers['content-disposition']), /attachment;.*Exportable Page\.zip/);
  const singleZip = unzipSync(new Uint8Array(mdRes.rawPayload));
  assert.ok(singleZip['page.md'], 'page.md present in single-page zip');
  assert.ok(singleZip[`assets/${uploaded.id}.png`], 'asset present in single-page zip');
  const pageMdText = Buffer.from(singleZip['page.md']).toString('utf8');
  assert.ok(pageMdText.includes('# Exportable Page'));
  assert.ok(pageMdText.includes('## Section'));
  assert.ok(pageMdText.includes('**Bold**'));
  assert.ok(pageMdText.includes('<u>under</u>'));
  assert.ok(pageMdText.includes('[link](https://example.com)'));
  assert.ok(pageMdText.includes('- [x] Checked'));
  assert.ok(pageMdText.includes('> **💡** Callout body'));
  assert.ok(pageMdText.includes('<details>\n<summary>Sum</summary>'));
  assert.ok(pageMdText.includes('```javascript\nconsole.log(1)\n```'));
  assert.ok(pageMdText.includes(`![Tiny](assets/${uploaded.id}.png)`));
  assert.ok(pageMdText.includes('Child Target'));
  assert.ok(!pageMdText.includes(`${childPage.id}.md`), 'single-page export keeps pageLink as plain text');

  // Viewer can export HTML with embedded data: URI and img-src data: CSP
  const htmlRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/export?format=html`,
    headers: auth(viewer.jwt),
  });
  assert.equal(htmlRes.statusCode, 200);
  assert.equal(htmlRes.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(
    htmlRes.headers['content-security-policy'],
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
  );
  assert.ok(htmlRes.body.includes('<!DOCTYPE html>'));
  assert.ok(htmlRes.body.includes('<h1 class="doc-title">Exportable Page</h1>'));
  assert.ok(htmlRes.body.includes('data:image/png;base64,'));

  // Page without images keeps plain .md and .html responses with img-src 'none'
  const plainMdRes = await app.inject({
    method: 'GET',
    url: `/pages/${childPage.id}/export?format=md`,
    headers: auth(viewer.jwt),
  });
  assert.equal(plainMdRes.statusCode, 200);
  assert.equal(plainMdRes.headers['content-type'], 'text/markdown; charset=utf-8');
  assert.match(String(plainMdRes.headers['content-disposition']), /attachment;.*Child Target\.md/);

  const plainHtmlRes = await app.inject({
    method: 'GET',
    url: `/pages/${childPage.id}/export?format=html`,
    headers: auth(viewer.jwt),
  });
  assert.equal(plainHtmlRes.statusCode, 200);
  assert.equal(
    plainHtmlRes.headers['content-security-policy'],
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'",
  );

  // Invalid format -> 400
  const badFmt = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/export?format=pdf`,
    headers: auth(viewer.jwt),
  });
  assert.equal(badFmt.statusCode, 400);

  // Cross-tenant / non-member -> 404
  const cross = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/export?format=md`,
    headers: auth(outsider.jwt),
  });
  assert.equal(cross.statusCode, 404);

  // Anonymous -> 401
  const anon = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/export?format=md`,
  });
  assert.equal(anon.statusCode, 401);
});

test('GET /workspaces/:id/export.zip creates valid archive with hierarchy, assets, manifest, audit row, and enforces roles/caps', async () => {
  const owner = await registerActor('ws-owner');
  const admin = await registerActor('ws-admin');
  const editor = await registerActor('ws-editor');
  const viewer = await registerActor('ws-viewer');
  const outsider = await registerActor('ws-outsider');

  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');
  await inviteAndAccept(owner, owner.workspaceId, editor, 'editor');
  await inviteAndAccept(owner, owner.workspaceId, viewer, 'viewer');

  const rootRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, title: 'Engineering' },
  });
  assert.equal(rootRes.statusCode, 200);
  const rootPage = JSON.parse(rootRes.body) as { id: string };

  const childRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, title: 'Runbook', parentId: rootPage.id },
  });
  assert.equal(childRes.statusCode, 200);
  const childPage = JSON.parse(childRes.body) as { id: string };

  const mp = buildMultipart('file', 'shot.png', 'image/png', TINY_PNG);
  const imgRes = await app.inject({
    method: 'POST',
    url: `/pages/${childPage.id}/images`,
    headers: { ...auth(owner.jwt), 'content-type': mp.contentType },
    payload: mp.payload,
  });
  assert.equal(imgRes.statusCode, 200);
  const uploaded = JSON.parse(imgRes.body) as { id: string };

  await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: {
      pageId: rootPage.id,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'pageLink', attrs: { pageId: childPage.id } }],
      }),
    },
  });

  await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: {
      pageId: childPage.id,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [
          { type: 'image', attrs: { imageId: uploaded.id, alt: 'Shot' } },
          { type: 'pageLink', attrs: { pageId: rootPage.id } },
        ],
      }),
    },
  });

  // Editor & viewer -> 403, outsider -> 404, anon -> 401
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/export.zip`, headers: auth(editor.jwt) })).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/export.zip`, headers: auth(viewer.jwt) })).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/export.zip`, headers: auth(outsider.jwt) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/export.zip` })).statusCode,
    401,
  );

  // Admin can export
  const zipRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/export.zip`,
    headers: auth(admin.jwt),
  });
  assert.equal(zipRes.statusCode, 200, zipRes.body);
  assert.equal(zipRes.headers['content-type'], 'application/zip');
  assert.equal(zipRes.headers['x-content-type-options'], 'nosniff');

  const files = unzipSync(new Uint8Array(zipRes.rawPayload));
  assert.ok(files['EXPORT-INFO.md'], 'EXPORT-INFO.md present');
  assert.ok(files['README.txt'], 'README.txt present');
  assert.ok(files['index.json'], 'index.json present');
  assert.ok(files['Engineering.md'], 'root page md present');
  assert.ok(files['Engineering/Runbook.md'], 'nested child page md present');

  const exportInfo = Buffer.from(files['EXPORT-INFO.md']).toString('utf8');
  assert.ok(exportInfo.includes('pages visible to the exporting user'));
  assert.ok(exportInfo.includes('Pages exported:** 3'));

  // Verify every internal link in the exported Markdown resolves to a real entry in the archive.
  const rootMd = Buffer.from(files['Engineering.md']).toString('utf8');
  const childMd = Buffer.from(files['Engineering/Runbook.md']).toString('utf8');
  assert.ok(rootMd.includes('[Runbook](Engineering/Runbook.md)'));
  assert.ok(childMd.includes('[Engineering](../Engineering.md)'));
  for (const [entryPath, bytes] of Object.entries(files)) {
    if (!entryPath.endsWith('.md') || entryPath === 'EXPORT-INFO.md') continue;
    const text = Buffer.from(bytes).toString('utf8');
    for (const m of text.matchAll(/(?<!!)\[[^\]]+\]\(([^)]+\.md)\)/g)) {
      const target = decodeURIComponent(m[1]);
      const baseDir = entryPath.includes('/') ? entryPath.slice(0, entryPath.lastIndexOf('/')) : '';
      const resolved = path.posix.normalize(baseDir ? `${baseDir}/${target}` : target);
      assert.ok(files[resolved], `internal link target ${resolved} from ${entryPath} exists in archive`);
    }
  }

  const assetKey = `assets/${uploaded.id}.png`;
  assert.ok(files[assetKey], `${assetKey} present`);
  const storedDiskBytes = fs.readFileSync(path.join(tempImageDir, `${uploaded.id}.png`));
  assert.deepEqual(Buffer.from(files[assetKey]), storedDiskBytes, 'image bytes match byte-for-byte');

  const manifest = JSON.parse(Buffer.from(files['index.json']).toString('utf8')) as {
    workspaceId: string;
    pages: Array<{ id: string; title: string; parentId: string | null; path: string }>;
  };
  assert.equal(manifest.workspaceId, owner.workspaceId);
  // 2 pages created here + the "Getting started" onboarding page (S3) every new workspace now starts with.
  assert.equal(manifest.pages.length, 3);
  assert.ok(manifest.pages.some((p) => p.title === 'Engineering'));
  assert.ok(manifest.pages.some((p) => p.title === 'Runbook'));
  assert.equal('email' in manifest, false);

  // Audit row recorded with counts
  const auditRows = await superC.query<{ action: string; meta: Record<string, unknown> }>(
    `SELECT action, meta FROM audit_log WHERE workspace_id = $1 AND action = $2`,
    [owner.workspaceId, AUDIT_ACTIONS.WORKSPACE_EXPORT],
  );
  assert.equal(auditRows.rows.length, 1);
  assert.equal(auditRows.rows[0].meta.pageCount, 3);
  assert.equal(auditRows.rows[0].meta.imageCount, 1);

  // Caps: page count cap -> 413
  const prevMaxPages = process.env.EXPORT_MAX_PAGES;
  process.env.EXPORT_MAX_PAGES = '2';
  try {
    const capRes = await app.inject({
      method: 'GET',
      url: `/workspaces/${owner.workspaceId}/export.zip`,
      headers: auth(owner.jwt),
    });
    assert.equal(capRes.statusCode, 413);
  } finally {
    if (prevMaxPages === undefined) delete process.env.EXPORT_MAX_PAGES;
    else process.env.EXPORT_MAX_PAGES = prevMaxPages;
  }

  // Caps: byte size cap -> 413
  const prevMaxBytes = process.env.EXPORT_MAX_BYTES;
  process.env.EXPORT_MAX_BYTES = '20';
  try {
    const capRes = await app.inject({
      method: 'GET',
      url: `/workspaces/${owner.workspaceId}/export.zip`,
      headers: auth(owner.jwt),
    });
    assert.equal(capRes.statusCode, 413);
  } finally {
    if (prevMaxBytes === undefined) delete process.env.EXPORT_MAX_BYTES;
    else process.env.EXPORT_MAX_BYTES = prevMaxBytes;
  }
});

test('GET /workspaces/:id/export.zip enforces per-user rate limit', async () => {
  const rlApp = buildApp({ rateLimitMax: 100 });
  try {
    const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const reg = await rlApp.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: `s7-rl-${uniq}@example.com`, password: 'password123', name: 'RL User' },
    });
    assert.equal(reg.statusCode, 200);
    const { accessToken } = JSON.parse(reg.body) as { accessToken: string };
    const wsRes = await rlApp.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) });
    const [{ id: workspaceId }] = JSON.parse(wsRes.body) as Array<{ id: string }>;

    let got429 = false;
    for (let i = 0; i < 7; i++) {
      const r = await rlApp.inject({
        method: 'GET',
        url: `/workspaces/${workspaceId}/export.zip`,
        headers: auth(accessToken),
      });
      if (r.statusCode === 429) {
        got429 = true;
        break;
      }
      assert.equal(r.statusCode, 200);
    }
    assert.equal(got429, true, 'expected 429 after exceeding per-hour export rate limit');
  } finally {
    await rlApp.close();
  }
});

test('workspace export handles missing assets on disk, sanitises reserved/duplicate names, and skips audit on failure', async () => {
  const owner = await registerActor('sol-fixes');

  // Create pages with Windows reserved name, trailing dots/spaces, NFD unicode, and case-insensitive duplicates
  for (const title of ['CON', 'Trailing...   ', 'Cafe\u0301', 'Notes', 'notes']) {
    const r = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(owner.jwt),
      payload: { workspaceId: owner.workspaceId, title },
    });
    assert.equal(r.statusCode, 200);
  }

  const imgPageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, title: 'WithMissingImage' },
  });
  const imgPage = JSON.parse(imgPageRes.body) as { id: string };

  const mp = buildMultipart('file', 'gone.png', 'image/png', TINY_PNG);
  const imgRes = await app.inject({
    method: 'POST',
    url: `/pages/${imgPage.id}/images`,
    headers: { ...auth(owner.jwt), 'content-type': mp.contentType },
    payload: mp.payload,
  });
  const uploaded = JSON.parse(imgRes.body) as { id: string };

  await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: {
      pageId: imgPage.id,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'image', attrs: { imageId: uploaded.id, alt: 'Gone' } }],
      }),
    },
  });

  // Delete the image file from disk to simulate a missing asset
  fs.unlinkSync(path.join(tempImageDir, `${uploaded.id}.png`));

  // Failed/aborted export (over-cap) must write NO audit row
  const prevMaxBytes = process.env.EXPORT_MAX_BYTES;
  process.env.EXPORT_MAX_BYTES = '10';
  try {
    const failRes = await app.inject({
      method: 'GET',
      url: `/workspaces/${owner.workspaceId}/export.zip`,
      headers: auth(owner.jwt),
    });
    assert.equal(failRes.statusCode, 413);
  } finally {
    if (prevMaxBytes === undefined) delete process.env.EXPORT_MAX_BYTES;
    else process.env.EXPORT_MAX_BYTES = prevMaxBytes;
  }

  const auditsBefore = await superC.query(
    `SELECT id FROM audit_log WHERE workspace_id = $1 AND action = $2`,
    [owner.workspaceId, AUDIT_ACTIONS.WORKSPACE_EXPORT],
  );
  assert.equal(auditsBefore.rows.length, 0, 'failed export must not write audit row');

  const okRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/export.zip`,
    headers: auth(owner.jwt),
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers['x-jotbury-export-incomplete'], '1');

  const files = unzipSync(new Uint8Array(okRes.rawPayload));
  assert.ok(files['_CON.md'], 'Windows reserved name CON renamed');
  assert.ok(files['Trailing.md'], 'trailing dots and spaces stripped');
  assert.ok(files['Caf\u00e9.md'], 'Unicode NFC normalized');
  assert.ok(files['Notes.md'], 'first Notes.md');
  assert.ok(files['notes (2).md'], 'case-insensitive duplicate suffixed with (2)');

  const pageMd = Buffer.from(files['WithMissingImage.md']).toString('utf8');
  assert.ok(pageMd.includes(`![missing image](missing:${uploaded.id})`));

  const infoMd = Buffer.from(files['EXPORT-INFO.md']).toString('utf8');
  assert.ok(infoMd.includes(uploaded.id), 'missing asset id listed in EXPORT-INFO.md');

  const auditsAfter = await superC.query(
    `SELECT id FROM audit_log WHERE workspace_id = $1 AND action = $2`,
    [owner.workspaceId, AUDIT_ACTIONS.WORKSPACE_EXPORT],
  );
  assert.equal(auditsAfter.rows.length, 1, 'successful export writes exactly one audit row');
});

test('workspace ZIP export streams many pages and multi-MB assets with bounded RSS growth', async () => {
  const owner = await registerActor('rss-test');
  const pageCount = 40;
  let firstPageId = '';
  for (let i = 0; i < pageCount; i++) {
    const r = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(owner.jwt),
      payload: { workspaceId: owner.workspaceId, title: `Page ${i}` },
    });
    assert.equal(r.statusCode, 200);
    const p = JSON.parse(r.body) as { id: string };
    if (i === 0) firstPageId = p.id;
    await app.inject({
      method: 'POST',
      url: '/blocks',
      headers: auth(owner.jwt),
      payload: {
        pageId: p.id,
        type: 'doc',
        content: JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: `Body for page ${i}` }] }],
        }),
      },
    });
  }

  // Create two 2 MB valid PNG-headered assets on disk via upload + padding or valid PNG
  // Upload TINY_PNG and replace its file on disk with a 2 MB buffer to test streaming without huge multipart
  const assetIds: string[] = [];
  for (let a = 0; a < 2; a++) {
    const mp = buildMultipart('file', `big-${a}.png`, 'image/png', TINY_PNG);
    const imgRes = await app.inject({
      method: 'POST',
      url: `/pages/${firstPageId}/images`,
      headers: { ...auth(owner.jwt), 'content-type': mp.contentType },
      payload: mp.payload,
    });
    assert.equal(imgRes.statusCode, 200);
    const { id } = JSON.parse(imgRes.body) as { id: string };
    const bigBuf = Buffer.alloc(2 * 1024 * 1024, a + 1);
    TINY_PNG.copy(bigBuf, 0);
    fs.writeFileSync(path.join(tempImageDir, `${id}.png`), bigBuf);
    assetIds.push(id);
  }

  const rssBefore = process.memoryUsage().rss;
  const res = await app.inject({
    method: 'GET',
    url: `/workspaces/${owner.workspaceId}/export.zip`,
    headers: auth(owner.jwt),
  });
  const rssAfter = process.memoryUsage().rss;
  assert.equal(res.statusCode, 200);
  assert.ok(
    rssAfter - rssBefore < 150 * 1024 * 1024,
    `RSS growth ${rssAfter - rssBefore} bytes exceeded 150 MB bound`,
  );

  const files = unzipSync(new Uint8Array(res.rawPayload));
  for (let i = 0; i < pageCount; i++) {
    assert.ok(files[`Page ${i}.md`], `Page ${i}.md round-trips`);
  }
  for (const id of assetIds) {
    assert.equal(files[`assets/${id}.png`].byteLength, 2 * 1024 * 1024);
  }
});
