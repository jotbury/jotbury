import { expect, test } from './fixtures.ts';
import { ageHistory } from '../helpers.ts';
import { authz, bodyOf, expectEditable, expectLines, line, openAs, pageOfTwo, removeLines, shownLines, typeLine } from './live-page.ts';

// While people wrote on a page without a break, its history had one version, the newest: what somebody had deleted early on
// could not be brought back. Now it has one for every five minutes. The test sets the clock of the history (ageHistory).

const LOST = 'Ada wrote this at the start';

test('two people write for an hour: what one of them deleted early on is brought back from the page history', async ({ page, browser, request }) => {
  const { plan, owner: ada, other: bob } = await pageOfTwo(request, [line('The plan')], ['Ada Owner', 'Bob Editor']);
  const context = await browser.newContext();
  const bobs = await context.newPage();
  await Promise.all([openAs(page, ada, plan), openAs(bobs, bob, plan)]);
  await expectEditable(page);
  await expectEditable(bobs);
  await typeLine(page, LOST);
  let lines = ['The plan', LOST];
  await expectLines(request, plan, [page, bobs], lines);

  let hour = true;
  for (let minute = 0; minute < 60; minute += 4) {
    if (minute === 8) {
      await removeLines(bobs, LOST);
      lines = lines.filter((text) => text !== LOST);
      await expectLines(request, plan, [page, bobs], lines);
    }
    await typeLine(minute % 8 ? bobs : page, `minute ${minute}`);
    lines.push(`minute ${minute}`);
    await expectLines(request, plan, [page, bobs], lines);
    hour = ageHistory(plan.id, 4);
    if (!hour && minute === 4) {
      // The clock of this server cannot be set. A new title is a version of its own, and the page's text goes on in the next one.
      const renamed = await request.patch(`/api/pages/${plan.id}`, { headers: authz(ada), data: { title: `${plan.title} 2` } });
      expect(renamed.ok(), await renamed.text()).toBeTruthy();
    }
  }

  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Page history' }).click();
  const versions = page.getByRole('listbox', { name: 'Version list' }).getByRole('option');
  // A save every four minutes: two of them share a version, the third one comes after its five minutes.
  await expect(versions).toHaveCount(hour ? 8 : 3);
  await versions.last().click();
  await expect(page.locator('.history-doc-preview').getByText(LOST)).toBeVisible();
  await page.getByRole('button', { name: 'Restore this version' }).click();
  // Bob is not in the middle of typing any more.
  await bobs.waitForTimeout(2_000);
  await page.getByRole('button', { name: 'Confirm restore' }).click();
  await expect(bodyOf(page).getByText(LOST)).toBeVisible();
  // Bob wrote on the page as well. All of it is in the history, so he sees the older text without being asked.
  await expect(bodyOf(bobs).getByText(LOST)).toBeVisible();
  await expect(bobs.getByRole('button', { name: 'Load their version' })).toHaveCount(0);
  await expectLines(request, plan, [page, bobs], await shownLines(page));
  // The hour is still in the history, and Bob goes on with what is there now.
  await typeLine(bobs, 'after it');
  await expect(bodyOf(page).getByText('after it')).toBeVisible();
  await context.close();
});
