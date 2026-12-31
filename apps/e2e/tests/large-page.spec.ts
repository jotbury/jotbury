import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import {
  backLive, bodyOf, expectEditable, expectLines, failRequests, insertAtEnd, insertOneByOne, line, newSafePage, openAs, passTimeUntil, SAVES, saveStatus, storedLines, TICKET, typeLine,
} from './live-page.ts';

// Live editing takes a page of up to 8 MB. When its connection fails the browser saves the page over REST, which until
// 2026-12-22 refused more than 1 MB.

const row = (n: number) => `${n} ${'words '.repeat(160)}`.trim();
const rows = (count: number) => Array.from({ length: count }, (_, i) => row(i + 1));

test('a page of 2 MB whose live connection fails is stored over REST, and goes live again', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const text = rows(2_000);
  const plan = await newSafePage(request, owner, text.map(line));
  await page.clock.install();
  const noLive = await failRequests(page, TICKET, 503);
  await openAs(page, owner, plan);
  await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
  await typeLine(page, 'typed without live editing');
  await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saved');
  expect(await storedLines(request, plan)).toEqual([...text, 'typed without live editing']);

  await noLive.stop();
  await backLive(page);
  await typeLine(page, 'typed live');
  await expect.poll(async () => (await storedLines(request, plan)).slice(-2), { timeout: 15_000 }).toEqual(['typed without live editing', 'typed live']);
  expect(await storedLines(request, plan)).toEqual([...text, 'typed without live editing', 'typed live']);
});

test('a page over the limit: it says that it is not saved, and does not send it again until something changes', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Keep this text')]);
  await failRequests(page, TICKET, 404);
  await openAs(page, owner, plan);
  await expectEditable(page);
  const saves: number[] = [];
  page.on('response', (res) => {
    if (SAVES.test(res.url()) && res.request().method() !== 'GET') saves.push(res.status());
  });
  // The editor refuses what is too large when it is pasted at once (paste-refused.spec.ts), so the end comes line by line.
  const text = rows(9_000).map(line);
  for (const part of [text.slice(0, 4_000), text.slice(4_000, 7_500)]) await insertAtEnd(page, part);
  await insertOneByOne(page, text.slice(7_500));
  await expect(saveStatus(page)).toHaveText('Could not save that change.', { timeout: 15_000 });
  expect(await storedLines(request, plan)).toEqual(['Keep this text']);
  await page.waitForTimeout(5_000);
  expect(saves).toEqual([400]);

  await bodyOf(page).focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('a few words instead');
  await expect(saveStatus(page)).toHaveText('Saved');
  expect(await storedLines(request, plan)).toEqual(['a few words instead']);
});

for (const status of [400, 413]) {
  test(`a save refused for what it contains (${status}) is not repeated; the next change is sent`, async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, [line('Keep this text')]);
    await page.clock.install();
    await failRequests(page, TICKET, 404);
    await openAs(page, owner, plan);
    await expectEditable(page);
    const refused = await failRequests(page, SAVES, status, ['PATCH', 'POST']);
    await typeLine(page, 'first');
    await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Could not save that change.');
    await page.clock.runFor(120_000);
    expect(refused.count()).toBe(1);
    await expect(saveStatus(page)).toHaveText('Could not save that change.');

    await refused.stop();
    await page.keyboard.type(' and second');
    await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saved');
    expect(await storedLines(request, plan)).toEqual(['Keep this text', 'first and second']);
  });
}

for (const status of [400, 413]) {
  test(`words whose save was refused (${status}) go into the live page when live editing is back`, async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, [line('Keep this text')]);
    await page.clock.install();
    const noLive = await failRequests(page, TICKET, 503); // not 404: that would end live editing for good
    await openAs(page, owner, plan);
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    const refused = await failRequests(page, SAVES, status, ['PATCH', 'POST']);
    await typeLine(page, 'refused over REST');
    await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Could not save that change.');
    expect(await storedLines(request, plan)).toEqual(['Keep this text']);

    // The saves stay refused: only the live page can store the words now.
    await noLive.stop();
    await backLive(page);
    await expect(saveStatus(page)).not.toHaveText('Could not save that change.');
    await expectLines(request, plan, [page], ['Keep this text', 'refused over REST']);
    await typeLine(page, 'typed live');
    await expectLines(request, plan, [page], ['Keep this text', 'refused over REST', 'typed live']);
    expect(refused.count()).toBe(1);
  });
}
