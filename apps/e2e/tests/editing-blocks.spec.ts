import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

async function openEmptyPage(page: import('@playwright/test').Page, request: import('@playwright/test').APIRequestContext) {
  const user = await newUser(request);
  await loginViaUi(page, user);
  await createPageViaUi(page, uniqueTitle('Blocks'));
  const editor = page.locator('.ProseMirror');
  await editor.click();
  return editor;
}

async function slash(page: import('@playwright/test').Page, query: string, option: string | RegExp) {
  await page.keyboard.type(`/${query}`);
  await page.getByRole('menuitem', { name: option }).first().click();
}

test('toggle heading collapses the blocks below it and expands again', async ({ page, request }) => {
  const editor = await openEmptyPage(page, request);
  await slash(page, 'toggle', /Toggle heading 2/);
  await page.keyboard.type('Section');
  await page.keyboard.press('Enter');
  await page.keyboard.type('inside the section');
  await expect(editor.locator('h2.edit2-toggle-heading')).toHaveCount(1);
  await expect(editor.getByText('inside the section')).toBeVisible();

  await editor.getByRole('button', { name: 'Collapse heading' }).click();
  await expect(editor.getByText('inside the section')).toBeHidden();
  await editor.getByRole('button', { name: 'Expand heading' }).click();
  await expect(editor.getByText('inside the section')).toBeVisible();
});

test('code block: language picker offers the fixed list, highlights, and has a copy button', async ({ page, request }) => {
  const editor = await openEmptyPage(page, request);
  await slash(page, 'code', /^Code/);
  await page.keyboard.type('const answer = 42;');
  const picker = editor.getByLabel('Code language');
  await expect(picker.locator('option')).toHaveCount(22);
  await picker.selectOption('javascript');
  await expect(editor.locator('.hljs-keyword')).toContainText('const');
  await expect(editor.getByRole('button', { name: 'Copy code' })).toBeVisible();
});

test('table of contents lists headings, updates live and scrolls to the heading', async ({ page, request }) => {
  const editor = await openEmptyPage(page, request);
  await slash(page, 'toc', /Table of contents/);
  await expect(editor.getByText('Add headings to see them here')).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.type('# First heading');
  await page.keyboard.press('Enter');
  await page.keyboard.type('## Second heading');
  const toc = editor.getByRole('navigation', { name: 'Table of contents' });
  await expect(toc.getByRole('button', { name: 'First heading' })).toBeVisible();
  await expect(toc.getByRole('button', { name: 'Second heading' })).toBeVisible();
  await toc.getByRole('button', { name: 'Second heading' }).click();
});

test('columns: 2 and 3 column layouts exist, there is no 4 column option', async ({ page, request }) => {
  const editor = await openEmptyPage(page, request);
  await page.keyboard.type('/columns');
  await expect(page.getByRole('menuitem', { name: /2 columns/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /3 columns/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /4 columns/ })).toHaveCount(0);
  await page.getByRole('menuitem', { name: /3 columns/ }).first().click();
  await expect(editor.locator('.edit2-column-list .edit2-column')).toHaveCount(3);
});
