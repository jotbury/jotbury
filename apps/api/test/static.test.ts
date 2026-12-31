import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.ts';

// Prove the production single-server mode: the API also serves the built web front end.
// We create a tiny throwaway "dist" (index.html + one asset), point WEB_DIST at it, and
// check: / serves index.html, assets are served, SPA routes fall back to index.html, and
// API 404s still return JSON (not the SPA shell).
function makeDist(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-dist-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><body>JOTBURY-INDEX</body></html>');
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("asset");');
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('serves the built web from the same origin as the API', async () => {
  const { dir, cleanup } = makeDist();
  process.env.WEB_DIST = dir;
  try {
    const app = buildApp();
    try {
      // 1) root serves index.html
      const root = await app.inject({ method: 'GET', url: '/' });
      assert.equal(root.statusCode, 200);
      assert.ok(root.body.includes('JOTBURY-INDEX'));

      // 2) static assets are served
      const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
      assert.equal(asset.statusCode, 200);
      assert.ok(asset.body.includes('asset'));
      // It is named after its content, so the browser keeps it; the page that names it is asked for every time, also
      // under the address of an asset that is no longer there.
      assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
      const gone = await app.inject({ method: 'GET', url: '/assets/gone.js' });
      for (const page of [root, gone]) {
        assert.ok(page.body.includes('JOTBURY-INDEX'));
        assert.equal(page.headers['cache-control'], 'public, max-age=0');
      }

      // 3) an unknown non-API route falls back to index.html (SPA client routing)
      const spa = await app.inject({ method: 'GET', url: '/workspaces/abc/pages/def' });
      // NOTE: /workspaces is an API prefix, so this must be a JSON 404, NOT the SPA shell.
      assert.equal(spa.statusCode, 404);
      assert.ok(spa.headers['content-type']?.includes('application/json'));

      // 4) a genuinely non-API path serves the SPA shell
      const shell = await app.inject({ method: 'GET', url: '/some/client/route' });
      assert.equal(shell.statusCode, 200);
      assert.ok(shell.body.includes('JOTBURY-INDEX'));

      // 5) an API route is intact (auth without a token -> 401, not the SPA shell)
      const api = await app.inject({ method: 'GET', url: '/auth/refresh' });
      assert.notEqual(api.statusCode, 200);
    } finally {
      await app.close();
    }
  } finally {
    delete process.env.WEB_DIST;
    cleanup();
  }
});

test('static serving is a no-op when there is no dist (dev/test)', async () => {
  const { dir, cleanup } = makeDist();
  // Point WEB_DIST at an EMPTY temp dir (exists but has no index.html) — the app must
  // still work as a pure API (unknown route -> JSON 404, not an HTML shell).
  fs.rmSync(path.join(dir, 'index.html'));
  process.env.WEB_DIST = dir;
  try {
    const app = buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/nope' });
      // no index.html to fall back to -> plain 404
      assert.equal(res.statusCode, 404);
    } finally {
      await app.close();
    }
  } finally {
    delete process.env.WEB_DIST;
    cleanup();
  }
});

test('the /api prefix (used by the built web client) reaches the API in production', async () => {
  const { dir, cleanup } = makeDist();
  process.env.WEB_DIST = dir;
  try {
    const app = buildApp();
    try {
      await app.ready();
      // The web client calls /api/... ; in production (no Vite proxy) the server must route it.
      // Unauthenticated /api call -> JSON 401, NOT the HTML shell.
      const ws = await app.inject({ method: 'GET', url: '/api/workspaces' });
      assert.equal(ws.statusCode, 401);
      assert.ok(ws.headers['content-type']?.includes('application/json'));

      // A /api auth route is reachable (POST refresh -> JSON, not a 404/HTML shell).
      const auth = await app.inject({ method: 'POST', url: '/api/auth/refresh' });
      assert.notEqual(auth.statusCode, 404);
      assert.ok(auth.headers['content-type']?.includes('application/json'));

      // An unknown /api path is a JSON 404 (not the SPA shell).
      const bogus = await app.inject({ method: 'GET', url: '/api/bogus' });
      assert.equal(bogus.statusCode, 404);
      assert.ok(bogus.headers['content-type']?.includes('application/json'));

      // The root API is still intact (no /api prefix).
      const root = await app.inject({ method: 'GET', url: '/workspaces' });
      assert.equal(root.statusCode, 401);
    } finally {
      await app.close();
    }
  } finally {
    delete process.env.WEB_DIST;
    cleanup();
  }
});

test('serves index.html with CSP allowing blob: images while keeping strict defaults', async () => {
  const { dir, cleanup } = makeDist();
  process.env.WEB_DIST = dir;
  try {
    const app = buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/' });
      assert.equal(res.statusCode, 200);
      const csp = String(res.headers['content-security-policy'] ?? '');
      const directives = Object.fromEntries(
        csp.split(';').map((part) => {
          const trimmed = part.trim();
          const space = trimmed.indexOf(' ');
          return space === -1 ? [trimmed, ''] : [trimmed.slice(0, space), trimmed.slice(space + 1)];
        }),
      );
      assert.equal(directives['img-src'], "'self' data: blob:");
      assert.equal(directives['script-src'], "'self'");
      assert.equal(directives['object-src'], "'none'");
      assert.equal(directives['worker-src'], "'self' blob:");
    } finally {
      await app.close();
    }
  } finally {
    delete process.env.WEB_DIST;
    cleanup();
  }
});
