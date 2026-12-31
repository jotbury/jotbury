import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { Desk } from './big-database.ts';
import { paragraph } from './editor-helpers.ts';
import { expect, test } from './fixtures.ts';
import { bodyOf, expectEditable, newSafePage, openAs } from './live-page.ts';

// The menus of the toolbar over marked text always opened downwards, also where the window ends.

/** Marks a line with a double click, after it was scrolled to this height in the window. */
async function mark(page: Page, height: number): Promise<void> {
  const line = bodyOf(page).getByText('line30', { exact: true });
  await scrollLine(page, height);
  await line.dblclick({ position: { x: 5, y: 8 } });
  await expect(toolbarOf(page)).toBeVisible();
}

const scrollLine = (page: Page, height: number): Promise<void> =>
  bodyOf(page).getByText('line30', { exact: true }).evaluate((el, to) => {
    let box = el.parentElement!;
    while (box.scrollHeight <= box.clientHeight || !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement!;
    box.scrollTop += el.getBoundingClientRect().top - to;
  }, height);

const toolbarOf = (page: Page): Locator => page.getByRole('toolbar', { name: 'Text formatting' });

const MENUS = [
  ['Turn into', 'button[aria-haspopup="menu"]'],
  ['Edit link', 'button[aria-label="Link"]'],
  ['Color palette', 'button[aria-label="Text and highlight color"]'],
] as const;

/** Where the menu stands: right below or above the toolbar, or elsewhere; and whether all of it is in the window. */
async function place(page: Page, menu: Locator): Promise<string> {
  const [bar, box] = [(await toolbarOf(page).boundingBox())!, (await menu.boundingBox())!];
  const inside = box.y >= 0 && box.y + box.height <= page.viewportSize()!.height;
  const [below, above] = [Math.round(box.y - bar.y - bar.height), Math.round(bar.y - box.y - box.height)];
  const where = below === 1 ? 'below' : above === 1 ? 'above' : 'elsewhere';
  return `${where}, ${inside ? 'inside' : 'cut off'}`;
}

async function openPage(page: Page, request: APIRequestContext): Promise<void> {
  const desk = await Desk.open(request);
  const lines = Array.from({ length: 60 }, (_, i) => paragraph(`line${i}`));
  const plan = await newSafePage(request, desk.user, lines as Parameters<typeof newSafePage>[2]);
  await openAs(page, desk.user, plan);
  await expectEditable(page);
}

test('the menus of the text toolbar are whole in the window, wherever the marked line stands', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openPage(page, request);
  for (const [height, expected] of [[370, ['below', 'below', 'below']], [440, ['above', 'below', 'below']], [660, ['above', 'above', 'above']]] as const) {
    await mark(page, height);
    for (const [i, [name, button]] of MENUS.entries()) {
      await toolbarOf(page).locator(button).click();
      const menu = toolbarOf(page).getByLabel(name, { exact: true });
      await expect(menu).toBeVisible();
      expect(await place(page, menu), `${name}, line at ${height}`).toBe(`${expected[i]}, inside`);
      await toolbarOf(page).locator(button).click();
      await expect(menu).toBeHidden();
    }
    await page.keyboard.press('Escape');
    await expect(toolbarOf(page)).toBeHidden();
  }
});

test('an open "Turn into" menu goes along when the page is scrolled, and its last entry can be chosen', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openPage(page, request);
  await mark(page, 200);
  await toolbarOf(page).locator(MENUS[0][1]).click();
  const menu = page.getByRole('menu', { name: 'Turn into' });
  expect(await place(page, menu)).toBe('below, inside');
  await scrollLine(page, 600);
  await expect.poll(() => place(page, menu)).toBe('above, inside');
  await scrollLine(page, 200);
  await expect.poll(() => place(page, menu)).toBe('below, inside');
  await scrollLine(page, 600);
  await menu.getByRole('menuitem').last().click();
  await expect(bodyOf(page).locator('pre')).toContainText('line30');
});

test('in a low window without room below or above, the menu is pushed up until all of it can be seen', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  await openPage(page, request);
  await mark(page, 250);
  await toolbarOf(page).locator(MENUS[0][1]).click();
  const menu = page.getByRole('menu', { name: 'Turn into' });
  expect(await place(page, menu)).toBe('elsewhere, inside');
  const { y, height } = (await menu.boundingBox())!;
  expect(y + height, 'no further up than it has to').toBe(480 - 8);
  // Lower than the menu itself: it begins at the top, and what is below can be reached by scrolling in it.
  await page.setViewportSize({ width: 1280, height: 300 });
  await expect.poll(async () => (await menu.boundingBox())!.y).toBe(8);
});
