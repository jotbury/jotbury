import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';
import { isLive } from './editor-helpers.ts';

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function openPageWithText(page: import('@playwright/test').Page, request: import('@playwright/test').APIRequestContext, text: string, title = uniqueTitle('Feel')) {
  const user = await newUser(request);
  await loginViaUi(page, user);
  await createPageViaUi(page, title);
  const editor = page.locator('.ProseMirror');
  // The editor of a new page is replaced once it is edited live. Text that was selected before that is not selected after it.
  await expect.poll(() => isLive(editor), { message: 'edited live' }).toBe(true);
  await editor.click();
  await page.keyboard.type(text);
  return { editor, token: user.accessToken };
}

async function selectLine(page: import('@playwright/test').Page) {
  await page.keyboard.press(`${MOD}+a`);
}

test('selection toolbar: appears on select, formats, colours, highlights and survives reload', async ({ page, request }) => {
  const title = uniqueTitle('Feel colours');
  const { editor, token } = await openPageWithText(page, request, 'hello colourful world', title);
  await selectLine(page);

  const toolbar = page.getByRole('toolbar', { name: 'Text formatting' });
  await expect(toolbar).toBeVisible();
  // The actions of the former fixed formatting row are all here.
  for (const name of ['Ask AI', 'H2', '• List', '1. List', 'Code block', 'Image']) {
    await expect(toolbar.getByRole('button', { name, exact: true })).toBeVisible();
  }

  await toolbar.getByRole('button', { name: 'Bold' }).click();
  await expect(editor.locator('strong')).toContainText('hello colourful world');

  await toolbar.getByRole('button', { name: 'Text and highlight color' }).click();
  await page.getByRole('button', { name: 'Red text' }).click();
  await expect(editor.locator('span.wc-text-red')).toContainText('hello colourful world');

  await toolbar.getByRole('button', { name: 'Text and highlight color' }).click();
  await page.getByRole('button', { name: 'Yellow background' }).click();
  await expect(editor.locator('mark.wc-bg-yellow')).toContainText('hello colourful world');

  // No style attribute is ever written for colour.
  expect(await editor.locator('span.wc-text-red, mark.wc-bg-yellow').evaluateAll((els) => els.some((e) => e.hasAttribute('style')))).toBe(false);

  // Wait for the save (it stores the NAME, never a CSS value), then reload.
  await expect
    .poll(async () => {
      const ws = (await (await request.get('/api/workspaces', { headers: { Authorization: `Bearer ${token}` } })).json()) as Array<{ id: string }>;
      const pages = (await (await request.get(`/api/pages?workspaceId=${ws[0].id}&all=1`, { headers: { Authorization: `Bearer ${token}` } })).json()) as Array<{ id: string; title: string }>;
      const id = pages.find((p) => p.title === title)?.id;
      return id ? (await request.get(`/api/pages/${id}/blocks`, { headers: { Authorization: `Bearer ${token}` } })).text() : '';
    }, { timeout: 15_000 })
    .toMatch(/\\"color\\":\\"yellow\\"/);
  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: title }).click();
  await expect(page.locator('.ProseMirror span.wc-text-red')).toContainText('hello colourful world');
  await expect(page.locator('.ProseMirror mark.wc-bg-yellow')).toContainText('hello colourful world');
});

test('keyboard shortcuts: Cmd+B, I, U, E and Cmd+Shift+S', async ({ page, request }) => {
  const { editor } = await openPageWithText(page, request, 'shortcuts');
  await selectLine(page);
  const checks: Array<[string, string, string]> = [
    ['b', 'strong', 'bold'],
    ['i', 'em', 'italic'],
    ['u', 'u', 'underline'],
    ['Shift+s', 's', 'strike'],
  ];
  for (const [key, tag, label] of checks) {
    await page.keyboard.press(`${MOD}+${key}`);
    await expect(editor.locator(tag), label).toHaveCount(1);
  }
  // Inline code excludes the other marks in Tiptap, so it is checked last.
  await page.keyboard.press(`${MOD}+e`);
  await expect(editor.locator('code')).toHaveCount(1);
});

test('toolbar is hidden inside a code block and Turn into changes the block', async ({ page, request }) => {
  const { editor } = await openPageWithText(page, request, 'turn me');
  await selectLine(page);
  const toolbar = page.getByRole('toolbar', { name: 'Text formatting' });
  await toolbar.getByRole('button', { name: /Text/ }).first().click();
  await page.getByRole('menuitem', { name: 'Heading 2', exact: true }).click();
  await expect(editor.locator('h2')).toContainText('turn me');
  await toolbar.getByRole('button', { name: /Heading 2/ }).click();
  await page.getByRole('menuitem', { name: 'Code', exact: true }).click();
  await expect(editor.locator('pre')).toContainText('turn me');
  // Select the text inside the code block itself (select-all would also span the paragraph after it).
  await editor.locator('pre').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await expect(toolbar).toBeHidden();
});

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

test('link: Cmd+K applies a link, rejects javascript:, pasting a URL over a selection links it, link can be removed', async ({ page, request }) => {
  const { editor } = await openPageWithText(page, request, 'click here');
  await selectLine(page);

  await page.keyboard.press(`${MOD}+k`);
  const input = page.getByLabel('Link URL');
  await expect(input).toBeVisible();
  await input.fill('javascript:alert(1)');
  await input.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Only http, https, and mailto');
  await expect(editor.locator('a')).toHaveCount(0);

  await input.fill('example.com');
  await input.press('Enter');
  const link = editor.locator('a');
  await expect(link).toHaveAttribute('href', 'https://example.com/');
  await expect(link).toHaveAttribute('rel', /noopener/);

  // Remove through the toolbar.
  await selectLine(page);
  await page.getByRole('toolbar', { name: 'Text formatting' }).getByRole('button', { name: 'Link' }).click();
  await page.getByRole('button', { name: 'Remove' }).click();
  await expect(editor.locator('a')).toHaveCount(0);

  // Paste a URL over the selected text.
  await selectLine(page);
  await page.evaluate(() => navigator.clipboard.writeText('https://jotbury.example/page'));
  await page.keyboard.press(`${MOD}+v`);
  await expect(editor.locator('a')).toHaveAttribute('href', 'https://jotbury.example/page');
});

test('block handle: shows on hover, menu has Turn into, Duplicate, Color and Delete, and duplicate/delete work', async ({ page, request }) => {
  const { editor } = await openPageWithText(page, request, 'first block');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second block');

  const first = editor.locator('p', { hasText: 'first block' });
  // An empty page is short, so the setup click can leave the pointer exactly where the hover goes; move away first.
  await page.mouse.move(0, 0);
  await first.hover();
  const handle = page.getByRole('button', { name: /Drag to move or click for block menu/ });
  await expect(handle).toBeVisible();
  await handle.click();

  const menu = page.getByRole('menu').first();
  for (const name of ['Turn into', 'Color', 'Duplicate', 'Delete']) {
    await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }

  await menu.getByRole('menuitem', { name: 'Color', exact: true }).click();
  await page.getByRole('button', { name: 'Blue background' }).click();
  await expect(editor.locator('[data-block-bg="blue"]')).toHaveCount(1);

  await first.hover();
  await handle.click();
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
  await expect(editor.locator('p', { hasText: 'first block' })).toHaveCount(2);

  await editor.locator('p', { hasText: 'first block' }).first().hover();
  await handle.click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await expect(editor.locator('p', { hasText: 'first block' })).toHaveCount(1);
});
