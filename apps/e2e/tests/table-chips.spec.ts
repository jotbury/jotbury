import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Wave 3 (approved design): active filter, sort and group settings show as chips under the toolbar; a chip opens its popover
// under itself; the chip row (with its dashed + Filter chip) is only there once a filter, sort or group exists, and the first
// filter is added from the toolbar.

test('a filter shows as a chip that opens its editor, and + Filter appears with it', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  await loginViaUi(page, user);
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByText('Website refresh')).toBeVisible();

  const chips = page.locator('.db-chips');
  await expect(chips).toHaveCount(0); // no filter yet, so no chip row

  // Add the first rule from the toolbar.
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Filter rows' });
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: /Add rule/ }).click();

  // The rule now shows as a chip; clicking it opens the same editor under the chip, inside the window.
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  const chip = chips.getByRole('button', { name: '1 rule' });
  await expect(chip).toBeVisible();
  await expect(chips.getByRole('button', { name: 'Add a filter' })).toBeVisible(); // the dashed + Filter chip
  await chip.click();
  await expect(editor).toBeVisible();
  const chipBox = await chip.boundingBox();
  const editorBox = await editor.boundingBox();
  if (!chipBox || !editorBox) throw new Error('no layout');
  expect(editorBox.y).toBeGreaterThanOrEqual(chipBox.y + chipBox.height - 1);
  expect(editorBox.x).toBeGreaterThanOrEqual(0);
  expect(editorBox.x + editorBox.width).toBeLessThanOrEqual(1440);
  await page.keyboard.press('Escape');

  // Removing the rule removes the chip again.
  await chip.click();
  await editor.getByRole('button', { name: /Clear|Remove|Delete/ }).first().click();
  await expect(chips.getByRole('button', { name: '1 rule' })).toHaveCount(0);
});
