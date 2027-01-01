import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { loginViaUi } from '../helpers.ts';
import { Desk } from './big-database.ts';
import { expect, test } from './fixtures.ts';

// Every column moves the same way, the title too, and a right-click on the head of a column opens the menu of a left click.

const heads = (page: Page) => page.locator('.db-table-th[data-col-id]');
const head = (page: Page, name: string): Locator => page.locator('.db-table-th[data-col-id]').filter({ hasText: name }).locator('.db-th-btn');
const menu = (page: Page, name: string) => page.getByRole('menu', { name: `${name} options` });

async function opened(page: Page, request: APIRequestContext, locked = false) {
  const desk = await Desk.open(request);
  const { id } = await desk.database('Journey');
  for (const name of ['Number', 'Family']) await desk.property(id, name, 'text');
  await desk.row(id, 'One', {});
  if (locked) await desk.patch(`/pages/${(await desk.get<{ pageId: string }>(`/databases/${id}`)).pageId}`, { locked: true });
  await loginViaUi(page, desk.user);
  await page.locator('.sidebar .page-name', { hasText: 'Journey' }).first().click();
  await expect(heads(page)).toHaveText(['Name', 'Number', 'Family']);
}

async function drag(page: Page, name: string, onto: string): Promise<void> {
  const [from, to] = [(await head(page, name).boundingBox())!, (await head(page, onto).boundingBox())!];
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
}

/** Whether the browser would show its own menu on a right-click there. */
const nativeMenu = (what: Locator) =>
  what.evaluate((el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })));

test('the title moves, and other columns go before it, and it stays so after a reload', async ({ page, request }) => {
  await opened(page, request);
  await drag(page, 'Name', 'Family');
  await expect(heads(page)).toHaveText(['Number', 'Family', 'Name']);
  await drag(page, 'Name', 'Number');
  await expect(heads(page)).toHaveText(['Name', 'Number', 'Family']);
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/views\//.test(r.url()) && r.ok());
  await drag(page, 'Number', 'Name');
  await expect(heads(page)).toHaveText(['Number', 'Name', 'Family']);
  await saved;
  await page.reload();
  await expect(heads(page)).toHaveText(['Number', 'Name', 'Family']);
  await expect(page.locator('[data-cell="0-1"]')).toContainText('One');
  await head(page, 'Name').focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(heads(page)).toHaveText(['Name', 'Number', 'Family']);
});

test('a right-click on the head of a column opens its menu', async ({ page, request }) => {
  await opened(page, request);
  for (const name of ['Name', 'Number']) {
    expect(await nativeMenu(head(page, name))).toBe(false);
    await expect(menu(page, name)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu(page, name)).toHaveCount(0);
  }
  await head(page, 'Number').click({ button: 'right' });
  await expect(menu(page, 'Number')).toBeVisible();
  await head(page, 'Family').click({ button: 'right' });
  await expect(menu(page, 'Family')).toBeVisible();
  await expect(menu(page, 'Number')).toHaveCount(0);
  // The field for the name keeps the browser's menu: paste, spelling.
  expect(await nativeMenu(menu(page, 'Family').getByRole('textbox', { name: 'Property name' }))).toBe(true);
  await menu(page, 'Family').getByRole('menuitem', { name: 'Hide in view' }).click();
  await expect(heads(page)).toHaveText(['Name', 'Number']);
});

test('in a locked database a right-click opens no menu of the column', async ({ page, request }) => {
  await opened(page, request, true);
  await head(page, 'Number').click({ button: 'right' });
  await expect(menu(page, 'Number')).toHaveCount(0);
});
