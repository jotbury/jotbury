import { expect, test } from './fixtures.ts';
import {
  createPageViaUi,
  expiredCopy,
  expireStoredAccess,
  loginViaUi,
  newUser,
  readSession,
  uniqueTitle,
  writeSession,
} from '../helpers.ts';

// 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

// Production bug 2026-12-17 (see trash.spec.ts): the 15-minute access token was never renewed. Uploads go through
// their own multipart path in the web client, so they are checked on their own here.
test('after the access token expires, uploading a cover image renews the session and saves the cover', async ({
  page,
  request,
}) => {
  const user = await newUser(request);
  await loginViaUi(page, user);
  await createPageViaUi(page, uniqueTitle('Expired Upload Page'));

  const seen: string[] = [];
  page.on('response', (res) => {
    const url = new URL(res.url());
    if (url.pathname === '/api/auth/refresh' || /^\/api\/pages\/[^/]+\/images$/.test(url.pathname)) {
      seen.push(`${res.request().method()} ${url.pathname.replace(/pages\/[^/]+/, 'pages/:id')} ${res.status()}`);
    }
  });

  await page.locator('.page-header-root').hover();
  await page.getByRole('button', { name: 'Add cover' }).click();
  const picker = page.getByRole('dialog', { name: 'Cover picker' });
  await picker.getByRole('tab', { name: 'Upload' }).click();

  await expireStoredAccess(page);

  await picker.getByLabel('Cover image').setInputFiles({ name: 'cover.png', mimeType: 'image/png', buffer: PNG });

  await expect(picker).not.toBeVisible();
  await expect(page.locator('.page-header-root .page-cover')).toBeVisible();
  // The first upload attempt is refused, the session is renewed once, and the same upload goes through.
  // Another request of the page may ask for the renewal at the same moment, so the first two answers come in either order.
  expect(seen.slice(0, 2).sort()).toEqual(['POST /api/auth/refresh 200', 'POST /api/pages/:id/images 401']);
  expect(seen[2]).toBe('POST /api/pages/:id/images 200');
});

// review of the first fix: video, audio and file blocks upload through their own XHR path, which did not renew.
test('after the access token expires, a file block upload renews the session once and inserts the file', async ({
  page,
  request,
}) => {
  const user = await newUser(request);
  await loginViaUi(page, user);
  await createPageViaUi(page, uniqueTitle('Expired File Upload'));
  const editor = page.locator('.ProseMirror');
  await editor.click();

  const seen: string[] = [];
  page.on('response', (res) => {
    const url = new URL(res.url());
    if (url.pathname === '/api/auth/refresh' || /^\/api\/pages\/[^/]+\/files$/.test(url.pathname)) {
      seen.push(`${res.request().method()} ${url.pathname.replace(/pages\/[^/]+/, 'pages/:id')} ${res.status()}`);
    }
  });
  await expireStoredAccess(page);

  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.type('/file');
  await page.getByRole('menuitem', { name: /^File/ }).first().click();
  await (await chooser).setFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from e2e\n') });

  await expect(editor.locator('.s4-file-name', { hasText: 'notes.txt' })).toBeVisible();
  // Another request of the page may ask for the renewal at the same moment, so the first two answers come in either order.
  expect(seen.slice(0, 2).sort()).toEqual(['POST /api/auth/refresh 200', 'POST /api/pages/:id/files 401']);
  expect(seen[2]).toBe('POST /api/pages/:id/files 200');
});

// review: a refresh token the server refuses (expired after 30 days, or revoked) left both tokens stored, so
// every poll asked /auth/refresh again and the screens kept saying "unauthorized". Now the session ends: tokens cleared,
// the sign-in screen shown, and /auth/refresh asked at most once.
test('a refused refresh token signs the tab out once instead of looping', async ({ page, request }) => {
  const user = await newUser(request);
  await loginViaUi(page, user);

  let refreshCalls = 0;
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/auth/refresh') refreshCalls += 1;
  });
  const pair = await readSession(page);
  expect(pair).toBeTruthy();
  // A refresh token the server does not know answers 401 exactly like an expired or revoked one.
  await writeSession(page, { access: expiredCopy(pair!.access), refresh: 'not-a-live-refresh-token-0000000000000000000' });

  await page.locator('.sidebar').getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByPlaceholder('Email')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(await readSession(page)).toBeNull();
  // Long enough for the minute notifications poll and the 10-second page poll to have fired again if a loop existed.
  await page.waitForTimeout(12_000);
  expect(refreshCalls).toBe(1);
});
