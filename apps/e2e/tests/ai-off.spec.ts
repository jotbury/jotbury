import { expect, test } from './fixtures.ts';
import { openDocPage } from './editor-helpers.ts';

// A server without an AI server says `aiOff` in /auth/me, and then nothing leads into AI. The answer is changed on its way
// to the browser, so that both kinds of server are tried against the one under test.
for (const off of [true, false]) {
  test(`with ${off ? 'aiOff no' : 'AI set up the'} ways into AI are shown`, async ({ page, request }) => {
    await page.route('**/api/auth/me', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { aiOff?: boolean };
      delete body.aiOff;
      await route.fulfill({ response, json: off ? { ...body, aiOff: true } : body });
    });
    const { editor } = await openDocPage(page, request);
    const shown = off ? 0 : 1;

    const chips = page.locator('.empty-chips');
    await expect(chips.getByRole('button', { name: 'To-do list' })).toBeVisible();
    await expect(chips.getByRole('button', { name: 'Ask AI' })).toHaveCount(shown);

    await editor.click();
    await page.keyboard.type('Some words');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');
    const menu = page.getByRole('menu', { name: 'Insert block' });
    await expect(menu.getByText('Heading 1', { exact: true })).toBeVisible();
    for (const name of ['Ask AI', 'Improve writing', 'Fix grammar', 'Simplify text']) {
      await expect(menu.getByText(name, { exact: true })).toHaveCount(shown);
    }
    await page.keyboard.press('Escape');

    await editor.locator('p', { hasText: 'Some words' }).click({ clickCount: 3 });
    const toolbar = page.getByRole('toolbar', { name: 'Text formatting' });
    await expect(toolbar).toBeVisible();
    await expect(toolbar.getByRole('button', { name: 'Ask AI' })).toHaveCount(shown);
    await expect(page.getByRole('button', { name: 'AI Tools' })).toHaveCount(shown);

    // What asks for AI by an event finds nobody either: no panel, and Escape is left to the page.
    await editor.evaluate((dom) => dom.dispatchEvent(new CustomEvent('jotbury:ask-ai')));
    await expect(page.getByRole('region', { name: 'Ask AI' })).toHaveCount(shown);
    if (off) {
      await page.keyboard.press('ArrowRight'); // without a selection the toolbar goes, and it handles Escape itself
      await expect(toolbar).toHaveCount(0);
      const escapeTaken = await page.evaluate(async () => {
        window.dispatchEvent(new CustomEvent('jotbury:selection-ai-action', { detail: { action: 'improve' } }));
        await new Promise((done) => setTimeout(done, 300));
        return !window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
      });
      expect(escapeTaken).toBe(false);
    }
  });
}
