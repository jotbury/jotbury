import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { openDocPage, text } from './editor-helpers.ts';

// The editor had two extensions called codeBlock and two called callout, and said so in the console of every page. The
// ones with colours and with an icon to choose are the ones that were used, and they are the only ones now.

const BLOCKS = [
  { type: 'codeBlock', attrs: { language: 'javascript' }, content: [text('let a = 1;')] },
  { type: 'callout', attrs: { icon: '🔥', color: null }, content: [text('mind the step')] },
];

/** What the editor complains about in the console from now on. */
function warnings(page: Page): string[] {
  const seen: string[] = [];
  page.on('console', (message) => {
    if (message.text().includes('[tiptap warn]')) seen.push(message.text());
  });
  return seen;
}

async function expectBlocks(editor: Locator): Promise<void> {
  await expect(editor.locator('pre .hljs-keyword')).toHaveText('let');
  await expect(editor.getByRole('button', { name: 'Change callout icon' })).toHaveText('🔥');
  await expect(editor.getByText('mind the step')).toBeVisible();
}

test('code has colours and a callout its icon, without a warning, in the editor and on the public page', async ({ page, request }) => {
  const inEditor = warnings(page);
  const { user, pageId, editor } = await openDocPage(page, request, BLOCKS);
  await expectBlocks(editor);
  expect(inEditor).toEqual([]);

  const shared = await request.post(`/api/pages/${pageId}/share`, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
    data: { permission: 'view' },
  });
  expect(shared.ok(), await shared.text()).toBeTruthy();
  const { token } = (await shared.json()) as { token: string };
  const visitor = await (await page.context().browser()!.newContext()).newPage();
  const onPublicPage = warnings(visitor);
  await visitor.goto(`/p/${token}`);
  await expectBlocks(visitor.locator('.ProseMirror'));
  expect(onPublicPage).toEqual([]);
  await visitor.context().close();
});
