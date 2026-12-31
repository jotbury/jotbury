import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { Desk } from './big-database.ts';
import type { DocNode } from './editor-helpers.ts';
import { loginViaUi } from '../helpers.ts';
import { authz, bodyOf, expectEditable, expectFrozen, memberOf, newSafePage, openAs, storedDoc } from './live-page.ts';

// Whoever may only read a page could tick its to-dos on their own screen: the box changed, nothing was saved, and the next
// time the page was opened it was as before.

const TODOS: DocNode[] = [
  {
    type: 'taskList',
    content: ['open one', 'done one'].map((value) => ({
      type: 'taskItem',
      attrs: { checked: value === 'done one' },
      content: [{ type: 'text', text: value }],
    })),
  },
];

/** Clicks both boxes, then the space bar: they stay as they are, on the screen and in the document behind it. */
async function expectBoxesDoNothing(body: Locator): Promise<void> {
  const open = body.getByRole('checkbox', { name: 'open one' });
  const done = body.getByRole('checkbox', { name: 'done one' });
  await expect(done).toBeChecked();
  const before = await body.evaluate((el) => (el as unknown as { editor: { getHTML: () => string } }).editor.getHTML());
  await open.click();
  await expect(open).not.toBeChecked();
  await done.click();
  await expect(done).toBeChecked();
  await done.press(' ');
  await expect(done).toBeChecked();
  expect(await body.evaluate((el) => (el as unknown as { editor: { getHTML: () => string } }).editor.getHTML())).toBe(before);
}

async function openRow(page: Page, title: string): Promise<Locator> {
  const row = page.locator('.db-table-row').filter({ hasText: title });
  await row.hover();
  await row.locator('.db-row-open-btn').click();
  return page.locator('.db-peek-panel .ProseMirror');
}

test('a viewer cannot tick a to-do, on the page and in the side panel of a row; an editor can', async ({ page, request, browser }) => {
  const desk = await Desk.open(request);
  const plan = await newSafePage(request, desk.user, TODOS as Parameters<typeof newSafePage>[2]);
  const db = await desk.database('Tasks');
  const row = await desk.row(db.id, 'A row');
  await desk.post('/blocks', { pageId: row, type: 'doc', content: JSON.stringify({ type: 'doc', content: TODOS }) });
  const viewer = await memberOf(request, plan, 'viewer', 'Vera');

  await openAs(page, viewer, plan);
  await expectFrozen(page);
  await expectBoxesDoNothing(bodyOf(page));
  await page.locator('.sidebar .page-name', { hasText: 'Tasks' }).first().click();
  const inRow = await openRow(page, 'A row');
  await expect(inRow).toHaveAttribute('contenteditable', 'false');
  await expectBoxesDoNothing(inRow);

  const own = await (await browser.newContext()).newPage();
  await openAs(own, desk.user, plan);
  await expectEditable(own);
  await bodyOf(own).getByRole('checkbox', { name: 'open one' }).click();
  await expect(bodyOf(own).getByRole('checkbox', { name: 'open one' })).toBeChecked();
  await expect.poll(async () => (await storedDoc(request, plan)).content![0].content![0].attrs?.checked).toBe(true);
  await own.context().close();
});

test('the to-dos in the version history cannot be ticked', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const plan = await newSafePage(request, desk.user, TODOS as Parameters<typeof newSafePage>[2]);
  await loginViaUi(page, desk.user);
  await page.goto(`/page/${plan.id}`);
  await expectEditable(page);
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Page history' }).click();
  await expectBoxesDoNothing(page.locator('.history-doc-preview .ProseMirror'));
});

test('a visitor with a view link cannot tick a to-do, one with an edit link can', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const plan = await newSafePage(request, desk.user, TODOS as Parameters<typeof newSafePage>[2]);
  const share = async (permission: 'view' | 'edit') => {
    const res = await request.post(`/api/pages/${plan.id}/share`, { headers: authz(desk.user), data: { permission } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return ((await res.json()) as { token: string }).token;
  };
  await page.goto(`/p/${await share('view')}`);
  await expect(page.getByText('Shared view')).toBeVisible();
  await expectBoxesDoNothing(bodyOf(page));

  await page.goto(`/p/${await share('edit')}`);
  await expectEditable(page);
  await bodyOf(page).getByRole('checkbox', { name: 'open one' }).click();
  await expect.poll(async () => (await storedDoc(request, plan)).content![0].content![0].attrs?.checked).toBe(true);
});
