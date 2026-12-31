import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { loginViaUi, newUser } from '../helpers.ts';
import { expect, test } from './fixtures.ts';

// A number typed over a cell that is selected but not open: the cell opens with the first key. "-" and "." are no numbers
// yet, so the field dropped them, and "-5" was stored as 5.

/** What is typed, and what is stored then: `undefined` for what was there before. */
const TYPED: Array<[string, number | undefined]> = [
  ['-5', -5],
  ['-12.5', -12.5],
  ['.5', 0.5],
  ['-.5', -0.5],
  ['5', 5],
  ['12', 12],
  ['+5', 5],
  ['-', undefined],
  ['.', undefined],
  ['5-', undefined],
  ['1e', undefined],
  ['a', undefined],
];

interface Amounts {
  /** The cell of the number typed as `keys`. */
  cell: (keys: string) => Locator;
  stored: (keys: string) => Promise<unknown>;
}

/** A table with one row for each of `typed`, all with the amount `before`. */
async function openAmounts(page: Page, request: APIRequestContext, typed: string[], before: number | null): Promise<Amounts> {
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const post = async (path: string, data: object) => {
    const res = await request.post(`/api${path}`, { headers, data });
    expect(res.ok(), `${path}: ${await res.text()}`).toBeTruthy();
    return ((await res.json()) as { id: string }).id;
  };
  const [{ id: workspace }] = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const database = await post(`/workspaces/${workspace}/databases`, { name: 'Orders' });
  const amount = await post(`/databases/${database}/properties`, { name: 'Amount', type: 'number' });
  const ids: Record<string, string> = {};
  for (const keys of typed) {
    ids[keys] = await post(`/databases/${database}/rows`, { title: `Typed ${keys}`, values: before === null ? {} : { [amount]: before } });
  }
  await post(`/databases/${database}/rows`, { title: 'Last' }); // Enter in the last row makes a new one
  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: 'Orders' }).first().click();
  return {
    cell: (keys) => page.locator(`[data-row-id="${ids[keys]}"] [data-cell$="-1"]`),
    stored: async (keys) => {
      const res = await request.get(`/api/rows/${ids[keys]}`, { headers });
      return ((await res.json()) as { values: Record<string, unknown> }).values[amount] ?? null;
    },
  };
}

const fieldIn = (cell: Locator) => cell.locator('input[type="number"]');
const openCell = (cell: Locator) => cell.locator('.db-cell-inner').click({ position: { x: 4, y: 4 } });

/** Types `keys` over the closed cell, and Enter. `afterFirst` runs once the first key has opened the cell. */
async function typeOver(page: Page, cell: Locator, keys: Iterable<string>, afterFirst = async () => {}): Promise<void> {
  await openCell(cell);
  await fieldIn(cell).press('Escape');
  await expect(fieldIn(cell)).toHaveCount(0);
  await expect(cell).toBeFocused();
  const [first, ...rest] = keys;
  await page.keyboard.press(first);
  await expect(fieldIn(cell)).toBeFocused();
  await afterFirst();
  for (const key of rest) await page.keyboard.press(key);
  await page.keyboard.press('Enter');
  await expect(fieldIn(cell)).toHaveCount(0);
}

for (const [where, before] of [['a number', 500], ['nothing', null]] as const) {
  test(`typed over a closed cell with ${where} in it, a number is stored as typed, and what is no number changes nothing`, async ({ page, request }) => {
    const { cell, stored } = await openAmounts(page, request, TYPED.map(([keys]) => keys), before);
    for (const [keys, number] of TYPED) {
      await typeOver(page, cell(keys), keys);
      await expect(cell(keys), keys).toHaveText(String(number ?? before ?? ''));
      await expect.poll(() => stored(keys), keys).toBe(number ?? before);
    }
    // Once more at the end: a wrong save would have arrived by now.
    for (const [keys, number] of TYPED) expect(await stored(keys), keys).toBe(number ?? before);
  });
}

test('the first key counts also in a browser that does not let the page type it', async ({ page, request }) => {
  await page.addInitScript(() => {
    document.execCommand = () => false;
  });
  const typed: Array<[string, Iterable<string>, number]> = [
    ['-5', '-5', -5],
    ['-.5', '-.5', -0.5],
    ['--5', '--5', -5],
    ['-', '-', 500],
    ['taken back', ['-', '5', 'Backspace', 'Backspace', '7'], 7],
  ];
  const { cell, stored } = await openAmounts(page, request, typed.map(([name]) => name), 500);
  for (const [name, keys, after] of typed) {
    await typeOver(page, cell(name), keys);
    await expect(cell(name), name).toHaveText(String(after));
    await expect.poll(() => stored(name), name).toBe(after);
  }
});

test('a "-" stays in the field while the table is drawn anew, and goes when it is taken back', async ({ page, request }) => {
  const { cell, stored } = await openAmounts(page, request, ['first', 'second', 'taken back'], 500);
  // The answer to the first save arrives after the "-" in the second cell.
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/api/rows/*', async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  await typeOver(page, cell('first'), '7');
  await typeOver(page, cell('second'), '-5', async () => {
    const answered = page.waitForResponse((res) => res.request().method() === 'PATCH');
    answer();
    await (await answered).finished();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  });
  await expect.poll(() => stored('second')).toBe(-5);
  expect(await stored('first')).toBe(7);

  await typeOver(page, cell('taken back'), ['-', 'Backspace', '7']);
  await expect.poll(() => stored('taken back')).toBe(7);
});

test('typed into an open cell, a number is stored as typed, in the table and in the side panel', async ({ page, request }) => {
  const { cell, stored } = await openAmounts(page, request, ['here'], 500);
  await openCell(cell('here'));
  for (const half of ['-', '1e']) {
    await page.keyboard.type(half);
    await page.keyboard.press('Enter');
    await expect(fieldIn(cell('here'))).toHaveCount(0);
    expect(await stored('here'), half).toBe(500);
    await openCell(cell('here'));
  }
  await page.keyboard.type('-12.5');
  await page.keyboard.press('Enter');
  await expect.poll(() => stored('here')).toBe(-12.5);

  await page.locator('[data-row-id]').first().hover();
  await page.locator('[data-row-id]').first().locator('.db-row-open-btn').click();
  const inPanel = page.locator('.db-peek-prop-row', { hasText: 'Amount' });
  await inPanel.locator('.db-cell-inner').click();
  await page.keyboard.type('-');
  await page.keyboard.press('Enter');
  await expect(fieldIn(inPanel)).toHaveCount(0);
  expect(await stored('here')).toBe(-12.5);
  await inPanel.locator('.db-cell-inner').click();
  await page.keyboard.type('-.5');
  await page.keyboard.press('Enter');
  await expect.poll(() => stored('here')).toBe(-0.5);
  await inPanel.locator('.db-cell-inner').click();
  await fieldIn(inPanel).fill(''); // emptied on purpose
  await page.keyboard.press('Enter');
  await expect.poll(() => stored('here')).toBe(null);
});
