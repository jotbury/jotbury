import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import os from 'node:os';
import { expect, type APIRequestContext, type APIResponse, type Locator, type Page } from '@playwright/test';

export interface TestUser {
  email: string;
  password: string;
  name: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
}

const TEST_PASSWORD = ['e2e', 'test', 'pass', 'only'].join('-');

export function uniqueTitle(prefix: string): string {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return `${prefix} ${suffix}`;
}

/**
 * The server has said yes. Its text is only read when it has not, and only the beginning is shown: Playwright keeps the
 * message of every expect until the end of the run, and with whole pages in them it ran out of memory.
 */
export async function okay(res: APIResponse): Promise<void> {
  if (!res.ok()) expect(`${res.status()} ${(await res.text()).slice(0, 400)}`, `the answer to ${res.url()}`).toBe('okay');
}

export async function newUser(request: APIRequestContext, name = 'E2E User'): Promise<TestUser> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `e2e-${suffix}@example.com`;

  const res = await request.post('/api/auth/register', {
    data: { email, password: TEST_PASSWORD, name },
  });
  if (!res.ok()) {
    const body = await res.text();
    throw new Error(`Failed to register E2E user (${res.status()}): ${body}`);
  }

  const data = (await res.json()) as {
    user: { id: string; email: string; name: string };
    accessToken: string;
    refreshToken: string;
  };

  return {
    email,
    password: TEST_PASSWORD,
    name,
    userId: data.user.id,
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
  };
}

export async function loginViaUi(
  page: Page,
  creds: { email: string; password: string },
): Promise<void> {
  await page.goto('/');
  await page.getByPlaceholder('Email').fill(creds.email);
  await page.getByPlaceholder('Password').fill(creds.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
}

export async function createPageViaUi(page: Page, title: string): Promise<void> {
  const emptyNewPage = page.getByRole('button', { name: 'New page' });
  if (await emptyNewPage.isVisible()) {
    await emptyNewPage.click();
  } else {
    await page.getByRole('button', { name: 'New private page' }).click();
  }
  const titleInput = page.getByLabel('Page title');
  // A freshly created page has an empty title; waiting for that avoids renaming the previously open page.
  await expect(titleInput).toHaveValue('');
  await titleInput.fill(title);
  await titleInput.press('Enter');
  await expect(page.locator('.sidebar .page-name', { hasText: title })).toBeVisible();
}

/**
 * Whether the server under test runs with guests on (JOTBURY_GUESTS), so the suite is correct against a server in either
 * mode (the staging gate passes only E2E_BASE_URL) and never skips a test. Two independent signals must agree, so a
 * test never shares its oracle with the app under test:
 *  - `/auth/me` answers `guests: true` only while the flag is on and leaves the key out when it is off
 *    (apps/api/src/auth/routes.ts); the web app picks its mode from this key (apps/web/src/api.ts);
 *  - a guest route, which checks the flag itself (apps/api/src/routes/guests.ts): `GET /me/shared-pages` is 200 when
 *    on and 404 when off.
 * If /auth/me ever stopped (or started) announcing guests while the routes say otherwise, every caller fails here.
 * E2E_GUESTS, when set ('1' on, '0' off), is a third check: the server must be in that mode.
 */
export async function serverHasGuests(request: APIRequestContext, user: TestUser): Promise<boolean> {
  const auth = { Authorization: `Bearer ${user.accessToken}` };
  const res = await request.get('/api/auth/me', { headers: auth });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = (await res.json()) as { user?: { id?: string }; guests?: unknown };
  expect(body.user?.id).toBe(user.userId);
  if (body.guests !== undefined) expect(body.guests, '/auth/me sends guests only as true').toBe(true);
  const announced = body.guests === true;

  const probe = await request.get('/api/me/shared-pages', { headers: auth });
  expect([200, 404], `GET /api/me/shared-pages answered ${probe.status()}`).toContain(probe.status());
  const routesOpen = probe.status() === 200;
  expect(announced, `/auth/me guests=${String(body.guests)} but GET /api/me/shared-pages answered ${probe.status()}`).toBe(routesOpen);

  const wanted = process.env.E2E_GUESTS;
  if (wanted !== undefined && wanted !== '') {
    expect(['0', '1'], `E2E_GUESTS must be 0 or 1, got ${wanted}`).toContain(wanted);
    expect(routesOpen, `E2E_GUESTS=${wanted} but the server under test has guests ${routesOpen ? 'on' : 'off'}`).toBe(wanted === '1');
  }
  return routesOpen;
}

/** One pending guest invite to look up: the invited address and, optionally, the page it grants. */
export interface GuestInviteQuery {
  email: string;
  pageId?: string;
  /** Default 'guest'. 'workspace': an ordinary inviter never gets that link either (review of gap 9). */
  kind?: 'guest' | 'workspace';
}

/** Minimal RFC 4180 CSV parser (quoted fields, doubled quotes, commas and newlines inside quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/** The newest pending guest invite for `q` among CSV rows with a header line (the invites table). */
export function pickGuestInviteToken(csv: string, q: GuestInviteQuery): string {
  const [head, ...rows] = parseCsv(csv);
  if (!head) return '';
  const col = (name: string) => head.indexOf(name);
  const iEmail = col('email');
  const iKind = col('kind');
  const iPage = col('page_id');
  const iAccepted = col('accepted_at');
  const iCreated = col('created_at');
  const iValue = col('token');
  if ([iEmail, iKind, iAccepted, iCreated, iValue].some((i) => i < 0)) return '';
  const hits = rows
    .filter(
      (r) =>
        (r[iEmail] ?? '').toLowerCase() === q.email.toLowerCase() &&
        r[iKind] === (q.kind ?? 'guest') &&
        (r[iAccepted] ?? '') === '' &&
        (q.pageId === undefined || r[iPage] === q.pageId),
    )
    .sort((x, y) => (x[iCreated] < y[iCreated] ? 1 : x[iCreated] > y[iCreated] ? -1 : 0));
  return hits[0]?.[iValue] ?? '';
}

/** Asks the database of the server under test, through psql: E2E_DB_URL, else the local e2e database (playwright.config.ts). */
function askDatabase(sql: string, what: string): { shown: string; out: string } {
  const url =
    process.env.E2E_DB_URL ||
    `postgresql://${encodeURIComponent(os.userInfo().username)}@127.0.0.1:${process.env.E2E_DB_PORT ?? '5432'}/${process.env.E2E_DB ?? 'jotbury_e2e'}`;
  const shown = url.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:***@');
  const res = spawnSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { encoding: 'utf8', timeout: 15_000 });
  if (res.error || res.status !== 0) {
    const why = (res.error?.message ?? res.stderr ?? '').split('\n').find((l) => l.trim()) ?? `exit ${res.status}`;
    throw new Error(
      `${what} unreadable: psql could not query ${shown} (${why.trim()}). The link is only mailed; the e2e ` +
        `run needs the data of the server under test (set E2E_INVITES_CMD or E2E_DB_URL when E2E_BASE_URL is a remote server).`,
    );
  }
  return { shown, out: res.stdout.trim() };
}

/**
 * The guest invite token for one pending invite. The link is only ever mailed (WH-04: no API returns it), so the test
 * reads it from the server under test, in this order:
 *   - E2E_INVITES_CMD: a command that prints the invites table as CSV with a header (the staging gate uses the
 *     read-only staging agent login, `ssh reader@staging.example.com`, which prints exactly that);
 *   - E2E_DB_URL: that database, through psql (any server, for example staging through a tunnel);
 *   - else the local e2e database 127.0.0.1:${E2E_DB_PORT:-5432}/${E2E_DB:-jotbury_e2e} (playwright.config.ts).
 * A source that cannot be read, or that has no such invite (so it is not the server's data), fails with one line
 * saying so, never with an empty value.
 */
export function readGuestInviteToken(q: GuestInviteQuery): string {
  const cmd = process.env.E2E_INVITES_CMD;
  if (cmd) {
    const res = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', timeout: 30_000 });
    if (res.error || res.status !== 0) {
      const why = (res.error?.message ?? res.stderr ?? '').split('\n').find((l) => l.trim()) ?? `exit ${res.status}`;
      throw new Error(`guest invite unreadable: E2E_INVITES_CMD failed (${why.trim()}).`);
    }
    const found = pickGuestInviteToken(res.stdout, q);
    if (!found) throw new Error('guest invite not found in the E2E_INVITES_CMD output: it is not the server under test\'s data.');
    return found;
  }
  const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const sql =
    `SELECT token FROM invites WHERE lower(email) = lower(${lit(q.email)}) AND kind = ${lit(q.kind ?? 'guest')} AND accepted_at IS NULL` +
    (q.pageId !== undefined ? ` AND page_id = ${lit(q.pageId)}` : '') +
    ' ORDER BY created_at DESC LIMIT 1';
  const { shown, out: found } = askDatabase(sql, 'guest invite');
  if (!found) {
    throw new Error(`guest invite not found in ${shown}: that database is not the one the server under test writes to (set E2E_DB_URL).`);
  }
  return found;
}

/**
 * Sets the clock of a page's history: everything in it is `minutes` older. False when the test cannot write the database of
 * the server under test: on staging it only reads the invites (E2E_INVITES_CMD, see readGuestInviteToken).
 */
export function ageHistory(pageId: string, minutes: number): boolean {
  if (process.env.E2E_INVITES_CMD) return false;
  const back = `- interval '${minutes} minutes'`;
  const sql = `UPDATE page_versions SET created_at = created_at ${back}, merged_at = merged_at ${back} WHERE page_id = '${pageId}' RETURNING 1`;
  const { shown, out } = askDatabase(sql, 'the history of a page');
  if (!out) throw new Error(`no history of the page in ${shown}: that database is not the one the server under test writes to (set E2E_DB_URL).`);
  return true;
}

/** Opens the workspace menu (top of the sidebar) and clicks one of its items, for example Members or Log out. */
export async function chooseWorkspaceMenuItem(page: Page, name: string): Promise<void> {
  await page.locator('.ws-switcher-trigger').click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

/** Opens a sidebar page row's ⋯ menu and clicks one of its items, for example Rename or Delete. */
export async function choosePageRowAction(page: Page, row: Locator, name: string): Promise<void> {
  await row.hover();
  await row.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

// An already-expired copy of an access token, the way 15 minutes would leave it: the same claims, re-signed with an
// `exp` in the past (against a remote server, whose signing key the suite does not hold, a token with a broken
// signature takes the same 401 path).
export function expiredCopy(token: string): string {
  const [header, payload] = token.split('.') as [string, string, string];
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ ...claims, iat: now - 3600, exp: now - 60 })).toString('base64url');
  // The local server's JWT_SECRET (playwright.config.ts).
  const sig = process.env.E2E_BASE_URL
    ? 'x'.repeat(43)
    : createHmac('sha256', 'e2e-local-only').update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

/** The browser's stored session (apps/web/src/session-refresh.ts: one key holding the token pair), or null. */
export async function readSession(page: Page): Promise<{ access: string; refresh: string } | null> {
  const raw = await page.evaluate(() => localStorage.getItem('jotbury.session'));
  return raw ? (JSON.parse(raw) as { access: string; refresh: string }) : null;
}

export async function writeSession(page: Page, pair: { access: string; refresh: string }): Promise<void> {
  await page.evaluate((v) => localStorage.setItem('jotbury.session', v), JSON.stringify(pair));
}

/** Replaces the stored access token with an expired copy of itself (the refresh token stays); returns the expired copy. */
export async function expireStoredAccess(page: Page): Promise<string> {
  const pair = await readSession(page);
  expect(pair, 'a signed-in session is stored').toBeTruthy();
  const expired = expiredCopy(pair!.access);
  await writeSession(page, { access: expired, refresh: pair!.refresh });
  return expired;
}

/**
 * The signed-in `member` accepts its pending workspace invite from the in-app Inbox (gap 9): an ordinary inviter never
 * gets the invite link, for any address (review of gap 9), so this is how a test adds an existing account.
 */
export async function acceptWorkspaceInviteFromInbox(request: APIRequestContext, member: TestUser): Promise<void> {
  const headers = { Authorization: `Bearer ${member.accessToken}` };
  const list = await request.get('/api/notifications', { headers });
  if (!list.ok()) throw new Error(`notifications (${list.status()}): ${await list.text()}`);
  const { invites } = (await list.json()) as { invites: Array<{ id: string; kind: string }> };
  const invite = invites.find((i) => i.kind === 'workspace');
  if (!invite) throw new Error('no pending workspace invite in the Inbox');
  const acc = await request.post(`/api/notifications/${invite.id}/accept`, { headers });
  if (!acc.ok()) throw new Error(`accept (${acc.status()}): ${await acc.text()}`);
}
