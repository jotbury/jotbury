import { newUser } from '../helpers.ts';
import { expect, test } from './fixtures.ts';
import { expectEditable, line, newSafePage, openAs } from './live-page.ts';

// "Edited 5m ago" asks the server for the page and the members every ten seconds. Every open tab did that, also those
// nobody sees: twenty tabs used up 240 of the 300 requests a person has in a minute.

test('a tab that nobody sees does not ask when its page was edited; one that is seen does', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Plan')]);
  await page.clock.install();
  await openAs(page, owner, plan);
  await expectEditable(page);
  let asked = 0;
  page.on('request', (r) => void (r.method() === 'GET' && new URL(r.url()).pathname === `/api/pages/${plan.id}` && asked++));
  const show = (hidden: boolean) =>
    page.evaluate((to) => Object.defineProperty(document, 'hidden', { configurable: true, get: () => to }), hidden);
  const inAMinute = async () => {
    asked = 0;
    await page.clock.runFor(60_000);
    return asked;
  };
  expect(await inAMinute()).toBe(6);
  await show(true);
  expect(await inAMinute()).toBe(0);
  await show(false);
  expect(await inAMinute()).toBe(6);
  await show(true);
  await page.clock.runFor(3_000); // the last question was asked this moment, and its answer would do
  asked = 0;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => asked).toBe(1);
});
