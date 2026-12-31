import http from 'node:http';
import { expect, test, type Page } from '@playwright/test';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser, okay, uniqueTitle } from '../helpers.ts';

// "From Notion" in the Import window, against a made-up Notion on this computer. The server under test asks there only when it
// runs with NODE_ENV=test and NOTION_API_URL (playwright.config.ts).
const NOTION = new URL(process.env.E2E_NOTION_URL ?? 'http://127.0.0.1:3197');
const KEY = 'ntn_made_up_key_for_the_browser_test';
const at = '2026-12-01T10:00:00.000Z';
const id = (n: number) => `3b000000-0000-4000-8000-00000000000${n}`;
const [HOME, UNDER, TABLE, ROW, ALONE] = [id(1), id(2), id(3), id(4), id(5)];
const text = (t: string) => [{ type: 'text', plain_text: t }];
const list = (results: unknown[]) => ({ object: 'list', results, has_more: false, next_cursor: null });
const page = (pageId: string, title: string, parent: object, column = 'title') => ({
  object: 'page', id: pageId, created_time: at, last_edited_time: at, parent, properties: { [column]: { id: 'title', type: 'title', title: text(title) } },
});
const pages: Record<string, object> = {
  [HOME]: page(HOME, 'Made-up home', { type: 'workspace' }),
  [UNDER]: page(UNDER, 'Made-up page under it', { type: 'page_id', page_id: HOME }),
  [ALONE]: page(ALONE, 'Made-up other page', { type: 'workspace' }),
  [ROW]: page(ROW, 'Made-up row', { type: 'database_id', database_id: TABLE }, 'Name'),
};
const table = {
  object: 'database', id: TABLE, created_time: at, last_edited_time: at, title: text('Made-up table'), parent: { type: 'page_id', page_id: HOME },
  properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} }, Go: { id: 'go', name: 'Go', type: 'button', button: {} } },
};
const block = (blockId: string, type: string, payload: object) => ({ object: 'block', id: blockId, type, [type]: payload });
const children: Record<string, object[]> = {
  [HOME]: [
    block('p1', 'paragraph', { rich_text: text('Words of the home page') }),
    block(UNDER, 'child_page', { title: 'Made-up page under it' }),
    block(TABLE, 'child_database', { title: 'Made-up table' }),
  ],
};

let notion: http.Server;
/** While set, Notion answers nothing about pages: the import stays at "Reading from Notion". */
let held: Promise<void> | null = null;

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  notion = http.createServer(async (req, res) => {
    const send = (value: unknown, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${KEY}`) return send({ code: 'unauthorized', message: 'API token is invalid.' }, 401);
    const [, , kind, which, more] = req.url!.split('?')[0]!.split('/');
    if (kind === 'search') return send(list([...Object.values(pages), table]));
    await held;
    if (kind === 'databases' && which === TABLE) return send(more === 'query' ? list([pages[ROW]!]) : table);
    if (kind === 'pages' && pages[which!]) return send(pages[which!]);
    if (kind === 'blocks') return send(list(children[which!] ?? []));
    return send({ code: 'object_not_found', message: 'no' }, 404);
  });
  await new Promise<void>((ok) => notion.listen(Number(NOTION.port), NOTION.hostname, ok));
});
test.afterAll(() => {
  notion.closeAllConnections();
  notion.close();
});

const dialog = (p: Page) => p.getByRole('dialog', { name: /Import/ });
async function openNotion(p: Page) {
  await p.locator('.sidebar').getByRole('button', { name: 'Import', exact: true }).click();
  await dialog(p).getByRole('tab', { name: /From Notion/ }).click();
}
async function connect(p: Page, key: string) {
  await dialog(p).getByLabel('Notion key').fill(key);
  await dialog(p).getByRole('button', { name: 'Continue' }).click();
}

test('a page with what is under it comes over from Notion, private, and its link opens it', async ({ page: p, request }) => {
  await loginViaUi(p, await newUser(request));
  await openNotion(p);
  await connect(p, 'ntn_a_key_that_notion_does_not_know');
  await expect(dialog(p)).toContainText('That Notion key was not accepted');
  await dialog(p).getByRole('button', { name: 'Start again' }).click();
  await expect(dialog(p).getByLabel('Notion key')).toHaveValue('');
  await connect(p, KEY);

  await expect(dialog(p).getByRole('heading', { name: 'Choose pages and tables' })).toBeFocused();
  await expect(dialog(p).getByText('Made-up row')).toHaveCount(0);
  for (const title of ['Made-up home', 'Made-up page under it', 'Made-up table', 'Select all']) {
    const shown = await dialog(p).getByText(title, { exact: true }).evaluate((e) => e.clientWidth >= e.scrollWidth && e.getBoundingClientRect().height < 30);
    expect(shown, `"${title}" can be read, on one line`).toBe(true);
  }
  await dialog(p).getByRole('checkbox', { name: 'Made-up home' }).check();
  await expect(dialog(p).getByRole('checkbox', { name: /Made-up page under it/ })).toBeChecked();
  await expect(dialog(p).getByRole('checkbox', { name: /Made-up table/ })).toBeDisabled();
  await expect(dialog(p).getByRole('checkbox', { name: 'Made-up other page' })).not.toBeChecked();
  await dialog(p).getByRole('button', { name: 'Continue' }).click();

  await expect(dialog(p).getByRole('heading', { name: 'Preview import' })).toBeVisible();
  for (const count of ['2 pages', '1 table', '1 row']) await expect(dialog(p).getByText(count, { exact: true })).toBeVisible();
  await expect(dialog(p)).toContainText('1 button column was skipped');
  await expect(p.locator('.sidebar').getByText('Made-up home'), 'nothing is made before the yes').toHaveCount(0);
  await dialog(p).getByRole('button', { name: 'Import', exact: true }).click();

  await expect(dialog(p).getByRole('heading', { name: 'Import complete' })).toBeVisible();
  await expect(p.locator('.sidebar').getByText('Made-up home')).toBeVisible();
  await dialog(p).getByRole('button', { name: 'Made-up home' }).click();
  await expect(dialog(p)).toHaveCount(0);
  await expect(p.getByLabel('Page title')).toHaveValue('Made-up home');
  await expect(p.getByText('Words of the home page')).toBeVisible();
  await expect(p.getByText('Made-up other page')).toHaveCount(0);
});

test('the window can be closed and opened again while it runs, and it can be stopped', async ({ page: p, request }) => {
  await loginViaUi(p, await newUser(request));
  await openNotion(p);
  await connect(p, KEY);
  await dialog(p).getByRole('checkbox', { name: 'Made-up other page' }).check();
  let letGo = () => {};
  held = new Promise((ok) => (letGo = ok));
  try {
    await dialog(p).getByRole('button', { name: 'Continue' }).click();
    await expect(dialog(p).getByRole('heading', { name: 'Reading from Notion' })).toBeVisible();
    await p.keyboard.press('Escape');
    await expect(dialog(p)).toHaveCount(0);
    await p.reload();
    await p.locator('.sidebar').getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog(p).getByRole('heading', { name: 'Reading from Notion' }), 'it shows where it is, without a click').toBeVisible();
    await dialog(p).getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog(p).getByLabel('Notion key')).toHaveValue('');
  } finally {
    letGo();
    held = null;
  }
});

test('a member who does not run the workspace sees only the import of files', async ({ page: p, request }) => {
  const [owner, member] = [await newUser(request), await newUser(request)];
  const headers = { authorization: `Bearer ${owner.accessToken}` };
  const [ws] = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const name = uniqueTitle('Shared');
  await okay(await request.patch(`/api/workspaces/${ws!.id}`, { headers, data: { name } }));
  await okay(await request.post('/api/invites', { headers, data: { workspaceId: ws!.id, email: member.email, role: 'editor' } }));
  await acceptWorkspaceInviteFromInbox(request, member);
  await loginViaUi(p, member);
  await p.locator('.ws-switcher-trigger').click();
  await p.getByRole('menu', { name: 'Workspace menu' }).getByText(name).click();
  await expect(p.locator('.ws-switcher-trigger')).toContainText(name);
  await p.locator('.sidebar').getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog(p)).toBeVisible();
  await expect(dialog(p).getByRole('tab')).toHaveCount(0);
  await expect(dialog(p)).toContainText('Choose Markdown');
});

test('a slow server, a Cancel before it has answered, and a late answer while files are imported', async ({ page: p, request }) => {
  await loginViaUi(p, await newUser(request));
  let wait = 0;
  await p.route('**/notion-import*', async (route) => {
    const ms = route.request().method() === (wait < 0 ? 'POST' : 'GET') ? Math.abs(wait) : 0;
    await new Promise((ok) => setTimeout(ok, ms));
    await route.continue().catch(() => {});
  });

  // Cancel while the key is on its way: the server ends up without an import, and so without the key.
  await openNotion(p);
  wait = -700;
  const stopped = p.waitForResponse((r) => r.request().method() === 'DELETE');
  await connect(p, KEY);
  await dialog(p).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog(p)).toHaveCount(0);
  expect(((await (await stopped).json()) as { step: string }).step).toBe('none');

  // Every answer takes longer than the time between two questions.
  wait = 1_800;
  await openNotion(p);
  await connect(p, KEY);
  await expect(dialog(p).getByRole('heading', { name: 'Choose pages and tables' })).toBeVisible({ timeout: 10_000 });

  // That import is still there when the window opens again. Files are chosen before the server has said so.
  await p.keyboard.press('Escape');
  await p.locator('.sidebar').getByRole('button', { name: 'Import', exact: true }).click();
  const late = p.waitForResponse((r) => r.url().includes('notion-import'));
  await dialog(p).locator('input[type=file]').setInputFiles({ name: 'words.md', mimeType: 'text/markdown', buffer: Buffer.from('# Words') });
  await late;
  await expect(dialog(p).getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');
});
