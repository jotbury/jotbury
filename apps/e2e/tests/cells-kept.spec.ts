import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { Desk, painted } from './big-database.ts';
import { expect, test } from './fixtures.ts';

// What is typed into a cell of a database: stored when it is meant, given up when it is not.

/** Per kind of cell: what is stored, what is typed over it, and what must be stored then. */
const CELLS: Record<string, { before: unknown; typed: string; after: unknown }> = {
  title: { before: 'Order', typed: 'Order for May', after: 'Order for May' },
  text: { before: 'old words', typed: 'new words ', after: 'new words' },
  url: { before: 'https://old.example', typed: 'https://new.exam', after: 'https://new.exam' },
  email: { before: 'old@example.com', typed: 'new@exam', after: 'new@exam' },
  phone: { before: '555 0100', typed: '555 01', after: '555 01' },
  number: { before: 500, typed: '12.5', after: 12.5 },
  date: { before: { start: '2031-01-02' }, typed: 'May 6, 2031', after: { start: '2031-05-06' } },
};
/** Typed so far, and not yet anything that can be stored: the stored value stays. */
const HALF: Record<string, string[]> = { number: ['-', '1e'], date: ['Ma', '2031-05'] };
const KINDS = Object.keys(CELLS);

const row = (page: Page): Locator => page.locator('[data-row-id]').first();

interface Opened {
  desk: Desk;
  database: string;
  stored: () => Promise<Record<string, unknown>>;
  /** Opens the cell of this kind and gives the field to type in. */
  open: (kind: string) => Promise<Locator>;
  /** Everything this browser has sent to change something, also while its page was closing. */
  sent: () => Promise<string[]>;
}

/** Written down in the browser: Playwright does not report what a closing page sends. */
async function changesSent(page: Page): Promise<() => Promise<string[]>> {
  const watch = () => {
    const { fetch } = window;
    window.fetch = (url, init) => {
      if (/\/(rows|views)\b/.test(String(url)) && ['PATCH', 'POST'].includes(init?.method ?? '')) {
        const sent = JSON.parse(localStorage.getItem('test.changes') ?? '[]') as string[];
        localStorage.setItem('test.changes', JSON.stringify([...sent, init!.body as string]));
        if (init!.keepalive) localStorage.setItem('test.outlives', String(Number(localStorage.getItem('test.outlives')) + 1));
      }
      return fetch(url, init);
    };
  };
  await page.evaluate(watch);
  await page.addInitScript(watch);
  return () => page.evaluate(() => JSON.parse(localStorage.getItem('test.changes') ?? '[]') as string[]);
}

/** How many of the changes were sent in a way that outlives the page. Without that a browser may drop them, and rarely does here. */
const outliving = (page: Page): Promise<number> => page.evaluate(() => Number(localStorage.getItem('test.outlives')));

async function openCells(page: Page, request: APIRequestContext, where: 'the table' | 'the side panel'): Promise<Opened> {
  const desk = await Desk.open(request);
  const { id: database } = await desk.database('Orders');
  const ids: Record<string, string> = {};
  for (const kind of KINDS.slice(1)) ids[kind] = await desk.property(database, `My ${kind}`, kind);
  const id = await desk.row(database, 'Order', Object.fromEntries(KINDS.slice(1).map((kind) => [ids[kind], CELLS[kind].before])));
  await desk.row(database, 'Next'); // Enter in the last row makes a new one
  await desk.openInBrowser(page, 'Orders');
  const sent = await changesSent(page);
  const line = row(page);
  const open = async (kind: string): Promise<Locator> => {
    if (where === 'the side panel') {
      const panel = page.locator('.db-peek-panel');
      if ((await panel.count()) === 0) {
        await line.hover();
        await line.locator('.db-row-open-btn').click();
      }
      await panel.locator('.db-peek-prop-row', { hasText: `My ${kind}` }).locator('.db-cell-inner').click();
    } else {
      await line.locator('.db-table-td').nth(KINDS.indexOf(kind)).locator('.db-cell-inner').click({ position: { x: 4, y: 4 } });
    }
    const field = kind === 'date' ? page.getByRole('textbox', { name: 'Date', exact: true }) : page.locator('.db-inline-input');
    if (kind === 'date') await field.click();
    await expect(field).toBeFocused();
    return field;
  };
  const stored = async () => {
    const { title, values } = await desk.get<{ title: string; values: Record<string, unknown> }>(`/rows/${id}`);
    return { title, ...Object.fromEntries(KINDS.slice(1).map((kind) => [kind, values[ids[kind]]])) };
  };
  return { desk, database, stored, open, sent };
}
const BEFORE = Object.fromEntries(KINDS.map((kind) => [kind, CELLS[kind].before]));

for (const where of ['the table', 'the side panel'] as const) {
  // The title of a row in its side panel is no cell: titles-kept.spec.ts.
  const kinds = where === 'the table' ? KINDS : KINDS.slice(1);

  test(`${where}: Escape gives up what was typed into a cell, Enter and a click elsewhere store it once`, async ({ page, request }) => {
    const { stored, open, sent } = await openCells(page, request, where);
    const expected: Record<string, unknown> = { ...BEFORE };
    let count = 0;
    for (const kind of kinds) {
      const field = await open(kind);
      await field.fill(CELLS[kind].typed);
      await page.keyboard.press('Escape');
      await expect(field).toHaveCount(0);
      await painted(page);
      expect(await sent(), `${kind}, Escape`).toHaveLength(count);
    }
    expect(await stored()).toEqual(BEFORE);
    for (const [i, kind] of kinds.entries()) {
      const field = await open(kind);
      await field.fill(CELLS[kind].typed);
      if (i % 2) await page.keyboard.press('Enter');
      if (!(i % 2) || kind === 'date') await page.locator(where === 'the table' ? '.db-title-input' : '.db-peek-topbar').click({ position: { x: 3, y: 3 } });
      await expect(field).toHaveCount(0);
      expected[kind] = CELLS[kind].after;
      await expect.poll(stored, kind).toEqual(expected);
      expect(await sent(), kind).toHaveLength((count += 1));
    }
  });
}

test('a cell that is typed over without being opened first stores the one key as well', async ({ page, request }) => {
  const { stored, open, sent } = await openCells(page, request, 'the table');
  for (const [i, [kind, key, after]] of ([['text', 'x', 'x'], ['number', '7', 7]] as const).entries()) {
    const field = await open(kind);
    await page.keyboard.press('Escape'); // the cell keeps the focus
    await expect(field).toHaveCount(0);
    await page.keyboard.press(key);
    await expect(field).toHaveValue(key);
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await stored())[kind]).toBe(after);
    expect(await sent()).toHaveLength(i + 1);
  }
});

test('a number that is not one yet leaves the stored one alone; an emptied cell is empty', async ({ page, request }) => {
  const { stored, open, sent } = await openCells(page, request, 'the table');
  for (const half of ['-', '1e', '.']) {
    const field = await open('number');
    await field.selectText();
    await page.keyboard.type(half);
    await page.locator('.db-title-input').click();
    await expect(field).toHaveCount(0);
    expect(await sent(), half).toEqual([]);
  }
  expect((await stored()).number).toBe(500);
  await (await open('number')).fill('');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await stored()).number).toBe(null);
});

test('a number typed over a closed cell is stored with its sign and its point; what is no number leaves the old one alone', async ({ page, request }) => {
  const { stored, open, sent } = await openCells(page, request, 'the table');
  let [number, count]: [unknown, number] = [500, 0];
  for (const keys of ['-', 'a', ' ', '5', '-5', '.5', '-.5', '-']) {
    const field = await open('number');
    await page.keyboard.press('Escape'); // the cell keeps the focus
    await expect(field).toHaveCount(0);
    await page.keyboard.press(keys[0]);
    await expect(field).toBeFocused();
    await page.keyboard.type(keys.slice(1));
    await page.keyboard.press('Enter');
    await expect(field).toHaveCount(0);
    if (keys.endsWith('5')) [number, count] = [Number(keys), count + 1];
    await expect.poll(async () => (await stored()).number, keys).toBe(number);
    expect(await sent(), keys).toHaveLength(count);
  }
});

for (const where of ['the table', 'the side panel'] as const) {
  test(`${where}: a slow save does not close the cell that was opened meanwhile`, async ({ page, request }) => {
    const { stored, open } = await openCells(page, request, where);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/api/rows/*', async (route) => {
      if (route.request().method() === 'PATCH' && route.request().postData()?.includes('new words')) await held;
      await route.continue();
    });
    await (await open('text')).fill('new words');
    const field = await open('phone');
    await field.fill('555 01');
    answer();
    await expect.poll(async () => (await stored()).text).toBe('new words');
    await page.waitForLoadState('networkidle');
    await painted(page);
    await expect(field).toHaveValue('555 01');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await stored()).phone).toBe('555 01');
  });
}

for (const where of ['the table', 'the side panel'] as const) {
  // The title of a row in its side panel is no cell: titles-kept.spec.ts.
  const kinds = where === 'the table' ? KINDS : KINDS.slice(1);

  test(`${where}: refreshing the tab while a cell is typed in stores what was typed, once`, async ({ page, request }) => {
    const { stored, open, sent } = await openCells(page, request, where);
    const expected: Record<string, unknown> = { ...BEFORE };
    for (const [i, kind] of kinds.entries()) {
      await (await open(kind)).fill('');
      await page.keyboard.type(CELLS[kind].typed);
      await page.reload();
      expected[kind] = CELLS[kind].after;
      await expect.poll(stored, kind).toEqual(expected);
      await expect(row(page)).toBeVisible();
      expect(await sent(), kind).toHaveLength(i + 1);
      expect(await outliving(page), kind).toBe(i + 1);
    }
  });

  // One test, and so one person, for each kind of cell: every refresh asks the server for about 15 things, and a person may ask for
  // 300 in a minute.
  for (const kind of kinds) {
    test(`${where}, ${kind}: refreshing stores nothing that was not typed, given up, emptied, or is not a whole value yet`, async ({ page, request }) => {
      const { stored, open, sent } = await openCells(page, request, where);
      const typed: Array<[string, () => Promise<void>]> = [
        ['nothing', async () => {}],
        ['emptied', async () => page.keyboard.press('Backspace')],
        ['only a space', async () => page.keyboard.type(' ')],
        ['the same again', async () => page.keyboard.type(kind === 'date' ? 'Jan 2, 2031' : String(CELLS[kind].before))],
        ...(HALF[kind] ?? []).map((half): [string, () => Promise<void>] => [half, () => page.keyboard.type(half)]),
      ];
      for (const [what, type] of typed) {
        const field = await open(kind);
        await field.selectText();
        await type();
        await page.reload();
        await expect(row(page)).toBeVisible();
        expect(await sent(), what).toEqual([]);
      }
      const field = await open(kind);
      await field.fill(CELLS[kind].typed);
      await page.keyboard.press('Escape');
      await expect(field).toHaveCount(0);
      expect(await sent(), 'Escape').toEqual([]);
      expect(await stored()).toEqual(BEFORE);
    });
  }
}

/** Tells the page that its tab is hidden, or shown again. The field keeps the focus, as in a browser that reports only this. */
const turn = (page: Page, state: 'hidden' | 'visible') =>
  page.evaluate((to) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => to });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);

test('a tab that goes to the background stores the cell and leaves it open as it reads', async ({ page, request }) => {
  const { stored, open, sent } = await openCells(page, request, 'the table');
  const more: Record<string, [string, unknown]> = {
    text: ['and more', 'new words and more'],
    number: ['5', 12.55],
    date: ['', { start: '2031-05-06' }],
  };
  let count = 0;
  for (const [kind, [rest, after]] of Object.entries(more)) {
    const field = await open(kind);
    await field.fill('');
    await page.keyboard.type(CELLS[kind].typed);
    await turn(page, 'hidden');
    await turn(page, 'hidden');
    await expect.poll(async () => (await stored())[kind]).toEqual(CELLS[kind].after);
    await turn(page, 'visible');
    await painted(page);
    await turn(page, 'hidden'); // nothing new since
    await turn(page, 'visible');
    await expect(field).toHaveValue(CELLS[kind].typed);
    await expect(field).toBeFocused();
    expect(await sent()).toHaveLength((count += 1));
    if (rest) {
      await page.keyboard.type(rest);
      await page.keyboard.press('Enter');
      await expect(field).toHaveCount(0);
      expect(await sent()).toHaveLength((count += 1));
    } else {
      await page.keyboard.press('Escape');
      await expect(field).toHaveCount(0);
    }
    await expect.poll(async () => (await stored())[kind]).toEqual(after);
  }
  expect(await sent()).toHaveLength(count);
});

test('a cell that could not be saved in the background is not sent over what somebody else has stored, unless the person says so', async ({ page, request }) => {
  const { desk, database, stored, open, sent } = await openCells(page, request, 'the table');
  await page.route('**/api/rows/*', (route) => route.fulfill({ status: 503, json: { error: 'The server is busy' } }), { times: 1 });
  const field = await open('text');
  await field.fill('new words');
  await turn(page, 'hidden');
  await expect(page.getByText('The server is busy')).toBeVisible();
  const { properties } = await desk.get<{ properties: Array<{ id: string; name: string }> }>(`/databases/${database}`);
  await desk.patch(`/rows/${await row(page).getAttribute('data-row-id')}`, { values: { [properties.find(({ name }) => name === 'My text')!.id]: 'their words' } });
  await turn(page, 'visible');
  await turn(page, 'hidden');
  await turn(page, 'visible');
  await painted(page);
  expect(await sent()).toHaveLength(1);
  expect((await stored()).text).toBe('their words');
  await expect(field).toHaveValue('new words');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await stored()).text).toBe('new words');
});

test('refreshing while a date with an end or a time is typed stores it with both', async ({ page, request }) => {
  const { desk, database, sent } = await openCells(page, request, 'the table');
  const at = (day: string) => new Date(`${day}T14:30:00`).toISOString();
  const timed = await desk.property(database, 'Meeting', 'date', { includeTime: true });
  const id = (await row(page).getAttribute('data-row-id'))!;
  const { properties } = await desk.get<{ properties: Array<{ id: string; name: string }> }>(`/databases/${database}`);
  const plain = properties.find(({ name }) => name === 'My date')!.id;
  await desk.patch(`/rows/${id}`, { values: { [plain]: { start: '2031-01-02', end: '2031-01-05' }, [timed]: { start: at('2031-01-02') } } });
  await page.reload();
  const stored = async (prop: string) => (await desk.get<{ values: Record<string, unknown> }>(`/rows/${id}`)).values[prop];
  const type = async (cell: number, label: string, text: string) => {
    await row(page).locator('.db-table-td').nth(cell).locator('.db-cell-inner').click({ position: { x: 4, y: 4 } });
    const field = page.getByRole('textbox', { name: label, exact: true });
    await field.click();
    await field.fill(text);
    await page.reload();
    await expect(row(page)).toBeVisible();
  };
  await type(KINDS.indexOf('date'), 'End date', 'Jan 1, 2031'); // before the start
  expect(await sent()).toEqual([]);
  await type(KINDS.indexOf('date'), 'End date', 'Jan 9, 2031');
  await expect.poll(() => stored(plain)).toEqual({ start: '2031-01-02', end: '2031-01-09' });
  await type(KINDS.indexOf('date'), 'Date', 'Jan 3, 2031');
  await expect.poll(() => stored(plain)).toEqual({ start: '2031-01-03', end: '2031-01-09' });
  await type(KINDS.length, 'Date', 'Jan 4, 2031');
  await expect.poll(async () => Date.parse(((await stored(timed)) as { start: string }).start)).toBe(Date.parse(at('2031-01-04')));
  expect(await sent()).toHaveLength(3);
});

test('refreshing stores no number for a "-" typed over a closed cell, and no end of a date that has no start', async ({ page, request }) => {
  const { desk, database, open, stored, sent } = await openCells(page, request, 'the table');
  await desk.property(database, 'Meeting', 'date');
  await page.reload();
  const field = await open('number');
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
  await page.keyboard.press('-');
  await expect(field).toBeFocused();
  await page.reload();
  await expect(row(page)).toBeVisible();
  await row(page).locator('.db-table-td').nth(KINDS.length).locator('.db-cell-inner').click({ position: { x: 4, y: 4 } });
  await page.getByRole('checkbox', { name: 'End date' }).check();
  await page.getByRole('textbox', { name: 'End date', exact: true }).fill('Jan 9, 2031');
  await page.reload();
  await expect(row(page)).toBeVisible();
  expect(await sent()).toEqual([]);
  expect(await stored()).toEqual(BEFORE);
});

test('refreshing in the middle of a value for several rows at once changes none of them', async ({ page, request }) => {
  const { stored, sent } = await openCells(page, request, 'the table');
  await row(page).hover();
  await row(page).getByRole('checkbox', { name: 'Select Order' }).click();
  await page.getByRole('button', { name: 'Set property' }).click();
  await page.getByRole('dialog', { name: 'Set property on selected rows' }).getByRole('button', { name: 'My text' }).click();
  await page.locator('.db-popover .db-inline-input').fill('half');
  await page.reload();
  await expect(row(page)).toBeVisible();
  expect(await sent()).toEqual([]);
  expect(await stored()).toEqual(BEFORE);
});

/** A second view, and what renames it: a double click on its tab. */
async function openViewName(page: Page, request: APIRequestContext) {
  const { desk, database, sent } = await openCells(page, request, 'the table');
  const id = await desk.view(database, 'Plan', 'table');
  await page.reload();
  const field = page.getByRole('textbox', { name: 'Rename view' });
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  await expect(tab('Plan')).toBeVisible();
  return {
    sent,
    field,
    tab,
    type: async (name: string, typed: string) => {
      await tab(name).dblclick();
      await expect(field).toBeFocused();
      await field.fill(typed);
    },
    stored: async () => (await desk.get<Array<{ id: string; name: string }>>(`/databases/${database}/views`)).find((view) => view.id === id)!.name,
    rename: (name: string) => desk.patch(`/views/${id}`, { name }),
    trash: () => desk.delete(`/views/${id}`),
    /** The next `times` names do not get through. */
    fail: (times: number) => page.route('**/api/views/*', (route) => route.fulfill({ status: 503, json: { error: 'The server is busy' } }), { times }),
  };
}

test('refreshing while a view is renamed keeps its name, once; Escape, an empty name and the old one send nothing', async ({ page, request }) => {
  const { sent, field, tab, type, stored } = await openViewName(page, request);
  for (const [typed, key] of [['Not this', 'Escape'], [' ', 'Enter'], ['Plan', 'Enter']]) {
    await type('Plan', typed);
    await page.keyboard.press(key);
    await expect(field).toHaveCount(0);
  }
  await type('Plan', '');
  await page.reload();
  await expect(tab('Plan')).toBeVisible();
  expect(await sent()).toEqual([]);

  await type('Plan', 'Plan for May');
  await page.reload();
  await expect.poll(stored).toBe('Plan for May');
  await expect(tab('Plan for May')).toBeVisible();
  await type('Plan for May', 'Plan for June');
  await page.locator('.db-title-input').click();
  await expect(tab('Plan for June')).toBeVisible();
  expect(await sent()).toEqual(['{"name":"Plan for May"}', '{"name":"Plan for June"}']);
});

test('a view name that did not get through stays in its field and is not sent over the new name of somebody else, unless the person says so', async ({ page, request }) => {
  const { sent, field, tab, type, stored, rename, fail } = await openViewName(page, request);
  const dismiss = page.getByRole('button', { name: 'Dismiss' });
  await fail(2);
  await type('Plan', 'Plan for May');
  await page.keyboard.press('Enter');
  await dismiss.click(); // takes the cursor out of the field: sent again, not told again
  await expect.poll(async () => (await sent()).length).toBe(2);
  await painted(page);
  await expect(dismiss).toHaveCount(0);
  await expect(field).toHaveValue('Plan for May');
  await turn(page, 'hidden');
  await expect.poll(stored).toBe('Plan for May');
  await expect(tab('Plan for May')).toBeVisible();

  await fail(1);
  await type('Plan for May', 'Plan for June');
  await page.keyboard.press('Enter');
  await expect(dismiss).toBeVisible();
  await rename('Their name');
  await turn(page, 'hidden');
  await expect.poll(async () => (await sent()).length).toBe(5);
  await dismiss.click();
  await turn(page, 'hidden');
  await painted(page);
  expect(await stored()).toBe('Their name');
  expect(await sent()).toHaveLength(5);
  await expect(field).toHaveValue('Plan for June');
  await field.press('Enter');
  await expect.poll(stored).toBe('Plan for June');
  await expect(tab('Plan for June')).toBeVisible();
});

test('a view name that is refused is told once and not sent again until it is changed', async ({ page, request }) => {
  const { sent, field, type, trash } = await openViewName(page, request);
  const dismiss = page.getByRole('button', { name: 'Dismiss' });
  await trash();
  await type('Plan', 'Plan for May');
  await page.keyboard.press('Enter');
  await dismiss.click();
  for (let i = 0; i < 3; i++) await turn(page, i % 2 ? 'visible' : 'hidden');
  await painted(page);
  expect(await sent()).toHaveLength(1);
  await expect(dismiss).toHaveCount(0);
  await field.fill('Plan for June');
  await page.keyboard.press('Enter');
  await expect(dismiss).toBeVisible();
  expect(await sent()).toHaveLength(2);
  await field.press('Escape');
  await expect(field).toHaveCount(0);
});

test('a view name on its way is sent once, and its field closes with the answer', async ({ page, request }) => {
  const { sent, field, tab, type } = await openViewName(page, request);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/api/views/*', async (route) => {
    await held;
    await route.fulfill({ status: 503, json: { error: 'The server is busy' } });
  }, { times: 1 });
  await type('Plan', 'Plan for May');
  await page.keyboard.press('Enter');
  await page.locator('.db-title-input').click();
  await painted(page);
  await expect(field).toHaveValue('Plan for May');
  expect(await sent()).toHaveLength(1);
  answer();
  await expect(page.getByText('The server is busy')).toBeVisible();
  await expect(field).toHaveValue('Plan for May');
  await field.press('Enter');
  await expect(tab('Plan for May')).toBeVisible();
  expect(await sent()).toHaveLength(2);
});

test('the answer to the name of one view does not close the field of another', async ({ page, request }) => {
  const { field, tab, type } = await openViewName(page, request);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/api/views/*', async (route) => {
    await held;
    await route.fallback();
  });
  await type('Plan', 'Plan for May');
  const [other] = await page.getByRole('tab').filter({ hasNotText: 'Plan' }).allInnerTexts();
  await type(other.trim(), 'Half a na');
  answer();
  await expect(tab('Plan for May')).toBeVisible();
  await painted(page);
  await expect(field).toHaveValue('Half a na');
  await expect(field).toBeFocused();
});

test('a refused cell goes back to what it was, and leaves alone what was saved in the meantime', async ({ page, request }) => {
  const { open, stored } = await openCells(page, request, 'the table');
  const text = (line: number) => page.locator('[data-row-id]').nth(line).locator('.db-table-td').nth(KINDS.indexOf('text'));
  const type = async (cell: Locator, value: string) => {
    await cell.locator('.db-cell-inner').click({ position: { x: 4, y: 4 } });
    await cell.locator('.db-inline-input').fill(value);
    await page.locator('.db-title-input').click();
  };
  /** Types something the server refuses, but not before `refuse` is called. */
  const typeRefused = async (cell: Locator) => {
    let refuse = () => {};
    const refused = new Promise<void>((resolve) => (refuse = resolve));
    await page.route('**/api/rows/*', async (route) => {
      await refused;
      await route.fulfill({ status: 503, json: { error: 'The server is busy' } });
    }, { times: 1 });
    const sending = page.waitForRequest('**/api/rows/*');
    await type(cell, 'refused words');
    await sending;
    return async () => {
      refuse();
      await page.getByRole('button', { name: 'Dismiss' }).click();
    };
  };
  let refuse = await typeRefused(text(0));
  await type(text(1), 'words of another row');
  await expect(text(1)).toHaveText('words of another row');
  await refuse();
  await expect(text(0)).toHaveText('old words');
  await expect(text(1)).toHaveText('words of another row');

  refuse = await typeRefused(text(0));
  await text(0).locator('.db-inline-input').fill('newer words'); // still open
  await page.locator('.db-title-input').click();
  await expect.poll(async () => (await stored()).text).toBe('newer words');
  await refuse();
  await expect(text(0)).toHaveText('newer words');

  // Two other cells of the row show what was typed into them, and are still on their way when this one is refused.
  refuse = await typeRefused(text(0));
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  // Not with `times`: what waits is let go when the last such route is used up.
  await page.route('**/api/rows/*', async (route) => {
    await held;
    await route.fallback();
  });
  await (await open('title')).fill('Order for May');
  await (await open('phone')).fill('555 0199');
  await open('email'); // the one before closes: a cell shows its field while it is open
  await refuse();
  await expect(text(0)).toHaveText('newer words');
  await expect(row(page).locator('.db-table-td').first()).toContainText('Order for May');
  await expect(row(page).locator('.db-table-td').nth(KINDS.indexOf('phone'))).toHaveText('555 0199');
  answer();
  await expect.poll(stored).toMatchObject({ title: 'Order for May', phone: '555 0199', text: 'newer words' });

  await page.route('**/api/rows/*', (route) => route.fulfill({ status: 503, json: { error: 'The server is busy' } }), { times: 1 });
  await (await open('title')).fill('Refused title');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Dismiss' })).toBeVisible();
  await expect(row(page).locator('.db-table-td').first()).toContainText('Order for May');
});
