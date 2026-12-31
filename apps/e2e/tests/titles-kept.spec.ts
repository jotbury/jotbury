import type { APIRequestContext, Locator, Page, Route } from '@playwright/test';
import { Desk, painted } from './big-database.ts';
import { expect, test } from './fixtures.ts';
import { loginViaUi } from '../helpers.ts';
import { clickInSidebar, expectEditable } from './live-page.ts';

// A title was stored only on Enter or when the field lost the focus. Whoever refreshed or closed the tab while typing, or
// went back in the browser, lost it.

const titleField = (within: Page | Locator): Locator => within.getByRole('textbox', { name: 'Page title' });

/**
 * Every title this browser sends from now on, in order. Written down in the browser: Playwright does not report what a
 * closing page sends.
 */
async function titlesSent(page: Page): Promise<() => Promise<string[]>> {
  const context = page.context();
  const watch = () => {
    const { fetch } = window;
    window.fetch = (url, init) => {
      const { title, name } = (init?.method === 'PATCH' ? JSON.parse(init.body as string) : {}) as { title?: string; name?: string };
      const sent = JSON.parse(localStorage.getItem('test.titles') ?? '[]') as string[];
      if ((title ?? name) !== undefined) localStorage.setItem('test.titles', JSON.stringify([...sent, title ?? name]));
      return fetch(url, init);
    };
  };
  await page.evaluate(watch);
  await page.addInitScript(watch);
  return async () => {
    const [origin] = (await context.storageState()).origins;
    return JSON.parse(origin.localStorage.find((item) => item.name === 'test.titles')?.value ?? '[]') as string[];
  };
}

interface Titled {
  field: Locator;
  /** The path its title is sent to. */
  path: string;
  stored: () => Promise<string>;
  /** Somebody else gives it a new title. */
  rename: (title: string) => Promise<void>;
}

/** The three fields that show a title while it is typed; each is opened with the title "Plan". */
const FIELDS: Record<string, (page: Page, desk: Desk) => Promise<Titled>> = {
  'a page': async (page, desk) => {
    const { id } = await desk.post('/pages', { workspaceId: desk.workspaceId, title: 'Plan' });
    await loginViaUi(page, desk.user);
    await page.goto(`/page/${id}`);
    await expectEditable(page);
    const path = `/pages/${id}`;
    return { field: titleField(page), path, stored: async () => (await desk.get<{ title: string }>(path)).title, rename: (title) => desk.patch(path, { title }) };
  },
  'a row in its side panel': async (page, desk) => {
    const { id: database } = await desk.database('Orders');
    const id = await desk.row(database, 'Plan');
    await desk.openInBrowser(page, 'Orders');
    const row = page.locator('.db-table-row', { hasText: 'Plan' });
    await row.hover();
    await row.locator('.db-row-open-btn').click();
    const field = titleField(page.locator('.db-peek-panel'));
    const path = `/rows/${id}`;
    return { field, path, stored: async () => (await desk.get<{ title: string }>(path)).title, rename: (title) => desk.patch(path, { title }) };
  },
  'a database': async (page, desk) => {
    const { id } = await desk.database('Plan');
    await desk.openInBrowser(page, 'Plan');
    const field = page.getByRole('textbox', { name: 'Database title' });
    const path = `/databases/${id}`;
    return { field, path, stored: async () => (await desk.get<{ name: string }>(path)).name, rename: (name) => desk.patch(path, { name }) };
  },
};

async function openTitled(page: Page, request: APIRequestContext, what: string): Promise<Titled & { desk: Desk }> {
  const desk = await Desk.open(request);
  const titled = await FIELDS[what](page, desk);
  await expect(titled.field).toHaveValue('Plan');
  return { ...titled, desk };
}

/** What `path` answers to a new title goes through `answer`; everything else is left alone. */
async function onRename(page: Page, path: string, answer: (route: Route) => Promise<void> | void): Promise<void> {
  await page.route(`**/api${path}`, (route) => (route.request().method() === 'PATCH' ? answer(route) : route.continue()));
}

/** Puts the cursor behind the title and types. */
async function typeBehind(page: Page, field: Locator, text: string): Promise<void> {
  await field.focus();
  await field.evaluate((el: HTMLTextAreaElement | HTMLInputElement) => el.setSelectionRange(el.value.length, el.value.length));
  await page.keyboard.type(text);
}

/**
 * What the browser reports when another tab comes to the front: it takes the focus from the window, not from the field, and
 * hides the tab. The test browser does neither, so it is told; in Chrome itself the order is the same.
 */
const TAB_LEFT = {
  focus: () => {
    const field = document.activeElement!;
    field.dispatchEvent(new FocusEvent('blur'));
    field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    window.dispatchEvent(new FocusEvent('blur'));
  },
  hidden: () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  },
};

async function leaveTab(page: Page, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await page.evaluate(TAB_LEFT.focus);
    await page.evaluate(TAB_LEFT.hidden);
    await painted(page);
  }
}

/** The messages about a failed save, as they come: a dialog for a page, a banner in a database. */
async function messagesOf(page: Page, what: string): Promise<() => Promise<number>> {
  let dialogs = 0;
  page.on('dialog', (dialog) => {
    dialogs++;
    void dialog.accept();
  });
  if (what === 'a page') return async () => dialogs;
  let banners = 0;
  return async () => {
    const banner = page.locator('.db-banner-error');
    while (await banner.count()) {
      banners++;
      await banner.getByRole('button', { name: 'Dismiss' }).dispatchEvent('click'); // the field keeps the focus
      await expect(banner).toHaveCount(0);
    }
    return banners;
  };
}

for (const what of Object.keys(FIELDS)) {
  test(`${what}: a title the server refuses is said to be so once, however often the tab is left, and is sent again when it is changed`, async ({ page, request }) => {
    const { field, path, stored } = await openTitled(page, request, what);
    const messages = await messagesOf(page, what);
    const names: string[] = [];
    let refusing = true;
    await onRename(page, path, (route) => {
      const { title, name } = route.request().postDataJSON() as { title?: string; name?: string };
      names.push((title ?? name)!);
      return refusing ? route.fulfill({ status: 404, json: { error: 'No such page' } }) : route.continue();
    });
    await typeBehind(page, field, ' for May');
    await leaveTab(page, 1);
    await expect.poll(messages).toBe(1);
    await field.focus();
    await leaveTab(page, 4);
    await field.blur();
    await field.focus();
    await painted(page);
    expect(names).toEqual(['Plan for May']);
    expect(await messages()).toBe(1);
    await expect(field).toHaveValue('Plan for May');

    // Enter sends it, and says so again.
    await field.press('Enter');
    await expect.poll(() => names).toEqual(['Plan for May', 'Plan for May']);
    await expect.poll(messages).toBe(2);
    await expect(field).toHaveValue('Plan for May');

    refusing = false;
    await typeBehind(page, field, ' and June');
    await leaveTab(page, 1);
    await expect.poll(stored).toBe('Plan for May and June');
    expect(await messages()).toBe(2);
  });

  test(`${what}: a title that did not get through is sent again whenever the tab is left, and said to be so once`, async ({ page, request }) => {
    const { field, path, stored } = await openTitled(page, request, what);
    const messages = await messagesOf(page, what);
    let tries = 0;
    await onRename(page, path, (route) => (++tries > 3 ? route.continue() : route.fulfill({ status: 503, json: { error: 'The server is busy' } })));
    await typeBehind(page, field, ' for May');
    for (const tried of [1, 2, 3]) {
      const answered = page.waitForResponse((res) => res.request().method() === 'PATCH');
      await page.evaluate(TAB_LEFT.hidden);
      await (await answered).finished();
      await painted(page);
      expect(await messages()).toBe(1);
      expect(tries).toBe(tried);
    }
    await page.evaluate(TAB_LEFT.hidden);
    await expect.poll(stored).toBe('Plan for May');
  });

  test(`${what}: a title that did not get through is not sent over the new title of somebody else, unless the person says so`, async ({ page, request }) => {
    const { field, path, stored, rename } = await openTitled(page, request, what);
    const messages = await messagesOf(page, what);
    const answers: number[] = [];
    await onRename(page, path, async (route) => {
      if (answers.length === 0) return void answers.push(503), route.fulfill({ status: 503, json: { error: 'The server is busy' } });
      const response = await route.fetch();
      answers.push(response.status());
      return route.fulfill({ response });
    });
    await typeBehind(page, field, ' for May');
    await leaveTab(page, 1);
    await expect.poll(messages).toBe(1);
    await rename('Their title');
    await leaveTab(page, 1);
    await expect.poll(messages).toBe(2);
    await leaveTab(page, 3);
    expect(answers).toEqual([503, 409]);
    expect(await messages()).toBe(2);
    expect(await stored()).toBe('Their title');
    await expect(field).toHaveValue('Plan for May');

    await field.press('Enter');
    await expect.poll(stored).toBe('Plan for May');
    expect(answers).toEqual([503, 409, 200]);
  });

  test(`${what}: when only the answer to a title was lost, the title typed after it is stored too`, async ({ page, request }) => {
    const { field, path, stored } = await openTitled(page, request, what);
    const messages = await messagesOf(page, what);
    let first = true;
    await onRename(page, path, async (route) => {
      if (!first) return route.continue();
      first = false;
      await route.fetch();
      await route.abort();
    });
    await typeBehind(page, field, ' for May');
    await leaveTab(page, 1);
    await expect.poll(messages).toBe(1);
    expect(await stored()).toBe('Plan for May');
    await typeBehind(page, field, ' and June');
    await leaveTab(page, 1);
    await expect.poll(stored).toBe('Plan for May and June');
    expect(await messages()).toBe(1);
  });

  test(`${what}: refreshing the tab while its title is typed keeps it, with one save`, async ({ page, request }) => {
    const { field, stored } = await openTitled(page, request, what);
    const sent = await titlesSent(page);
    await typeBehind(page, field, ' for May');
    expect(await sent()).toEqual([]);
    await page.reload();
    await expect.poll(stored).toBe('Plan for May');
    expect(await sent()).toEqual(['Plan for May']);
  });

  test(`${what}: refreshing sends nothing when nothing was typed, after Escape, or while the title is empty`, async ({ page, request }) => {
    const { field, stored } = await openTitled(page, request, what);
    const sent = await titlesSent(page);
    await field.focus();
    await page.reload();
    await expect.poll(stored).toBe('Plan');
    if (what !== 'a row in its side panel') {
      await expect(field).toHaveValue('Plan');
      await typeBehind(page, field, ' for May');
      await page.keyboard.press('Escape');
      await expect(field).toHaveValue('Plan');
      await page.reload();
      await expect(field).toHaveValue('Plan');
      await typeBehind(page, field, ' '); // no change
      await field.blur();
      await expect(field).toHaveValue('Plan');
      await field.fill('');
      await page.reload();
      await expect(field).toHaveValue('Plan');
    } else {
      // Its panel is closed by a refresh, and by Escape.
      const row = page.locator('.db-table-row', { hasText: 'Plan' });
      const open = async () => {
        await row.hover();
        await row.locator('.db-row-open-btn').click();
        await expect(field).toHaveValue('Plan');
      };
      await open();
      await typeBehind(page, field, ' for May');
      await page.keyboard.press('Escape');
      await expect(field).toHaveCount(0);
      await page.reload();
      await open();
      await field.fill('');
      await page.reload();
      await expect(row).toBeVisible();
    }
    expect(await sent()).toEqual([]);
    expect(await stored()).toBe('Plan');
  });

  test(`${what}: a tab that goes to the background saves the title once and leaves the field as it reads`, async ({ page, request }) => {
    const { field, stored } = await openTitled(page, request, what);
    const sent = await titlesSent(page);
    await typeBehind(page, field, ' for ');
    const turn = (state: string) =>
      page.evaluate((to) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => to });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await turn('visible');
    expect(await sent()).toEqual([]);
    await turn('hidden');
    await turn('hidden');
    await expect.poll(stored).toBe('Plan for');
    expect(await sent()).toEqual(['Plan for']);
    await turn('visible');
    await page.keyboard.type('May');
    await expect(field).toHaveValue('Plan for May');
    await field.blur();
    await expect.poll(stored).toBe('Plan for May');
    await expect(field).toHaveValue('Plan for May');
    expect(await sent()).toEqual(['Plan for', 'Plan for May']);

    // Not every browser reports both when a tab goes away: the other one alone is enough as well.
    await typeBehind(page, field, ' and June');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await expect.poll(stored).toBe('Plan for May and June');
  });

  test(`${what}: a title that is empty when another tab comes to the front is still empty afterwards`, async ({ page, request }) => {
    const { field, stored } = await openTitled(page, request, what);
    const sent = await titlesSent(page);
    let title = 'Plan';
    const reports = ['focus', 'hidden'] as const;
    for (const event of reports) {
      const name = `New name after ${event}`;
      await field.fill('');
      await page.evaluate(TAB_LEFT[event]);
      await painted(page);
      await expect(field).toHaveValue('');
      expect(await stored()).toBe(title);
      await page.keyboard.type(name);
      await field.press('Enter');
      await expect.poll(stored).toBe(name);
      await expect(field).toHaveValue(name);
      title = name;
    }
    expect(await sent()).toEqual(reports.map((event) => `New name after ${event}`));

    // Left for something else on the page, it is as before: a database keeps its name.
    await field.fill('');
    await field.blur();
    await expect(field).toHaveValue(what === 'a database' ? title : '');
    await expect.poll(stored).toBe(what === 'a database' ? title : '');
  });

  test(`${what}: a title that could not be saved stays on the screen and is sent again when the tab is left`, async ({ page, request }) => {
    const { field, path, stored } = await openTitled(page, request, what);
    const alerts: string[] = [];
    page.on('dialog', (dialog) => {
      alerts.push(dialog.message());
      void dialog.accept();
    });
    let refused = 0;
    await onRename(page, path, (route) => (refused++ ? route.continue() : route.fulfill({ status: 503, json: { error: 'The server is busy' } })));
    await typeBehind(page, field, ' for May');
    await field.blur();
    if (what === 'a page') await expect.poll(() => alerts).toEqual(['Could not save that change. Please try again.']);
    else await expect(page.getByText('The server is busy')).toBeVisible();
    await expect(field).toHaveValue('Plan for May');
    expect(await stored()).toBe('Plan');
    await page.reload();
    await expect.poll(stored).toBe('Plan for May');
  });

  test(`${what}: a slow save neither takes back what is typed meanwhile nor arrives after the newer one`, async ({ page, request }) => {
    const { field, path, stored } = await openTitled(page, request, what);
    const held: Route[] = [];
    await onRename(page, path, (route) => {
      if (held.length === 2) return route.continue();
      held.push(route);
    });
    await typeBehind(page, field, ' A');
    await field.blur();
    await expect.poll(() => held.length).toBe(1);

    // The first answer comes while the second word is being typed.
    await typeBehind(page, field, ' B');
    const answered = page.waitForResponse((r) => r.request().method() === 'PATCH');
    await held[0].continue();
    await answered;
    await painted(page);
    await expect(field).toHaveValue('Plan A B');

    // The second save hangs while a third title is typed: it is called back.
    await field.blur();
    await expect.poll(() => held.length).toBe(2);
    const calledBack = page.waitForEvent('requestfailed', (r) => r.method() === 'PATCH');
    await typeBehind(page, field, ' C');
    await field.blur();
    expect(Object.values((await calledBack).postDataJSON() as object)).toEqual(['Plan A B']);
    await expect.poll(stored).toBe('Plan A B C');
    await painted(page);
    await expect(field).toHaveValue('Plan A B C');
  });
}

for (const [how, leave] of Object.entries({
  'closing the tab': (page: Page) => page.close({ runBeforeUnload: true }),
  'going back in the browser': (page: Page) => page.goBack(),
})) {
  test(`${how} while typing the title of a page keeps it, with one save`, async ({ page, request }) => {
    const { field, desk, stored } = await openTitled(page, request, 'a page');
    await desk.post('/pages', { workspaceId: desk.workspaceId, title: 'Other' });
    await page.reload();
    await clickInSidebar(page, 'Other');
    await expect(field).toHaveValue('Other');
    await clickInSidebar(page, 'Plan');
    await expect(field).toHaveValue('Plan');
    const sent = await titlesSent(page);
    await typeBehind(page, field, ' for May');
    await leave(page);
    await expect.poll(stored).toBe('Plan for May');
    expect(await sent()).toEqual(['Plan for May']);
  });
}

const renameField = (page: Page): Locator => page.locator('.page-rename');

/** Opens the field for a new name in the row of `name`, and types `text` over what is in it. */
async function renameInSidebar(page: Page, name: string, text?: string): Promise<void> {
  const row = page.locator('.sidebar .page-row', { hasText: name }).first();
  await row.hover();
  await row.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  if (text !== undefined) await renameField(page).fill(text);
}

test('refreshing while renaming a page in the sidebar keeps the name; Escape still cancels', async ({ page, request }) => {
  const { field, stored } = await openTitled(page, request, 'a page');
  const sent = await titlesSent(page);
  // Given up, emptied, or left as it was.
  for (const [name, key] of [['Not this', 'Escape'], ['  ', 'Enter'], ['Plan ', 'Enter']]) {
    await renameInSidebar(page, 'Plan', name);
    await page.keyboard.press(key);
    await expect(renameField(page)).toHaveCount(0);
  }
  await page.reload();
  await expect(field).toHaveValue('Plan');
  expect(await sent()).toEqual([]);

  await renameInSidebar(page, 'Plan', 'Plan for May');
  await page.reload();
  await expect.poll(stored).toBe('Plan for May');
  expect(await sent()).toEqual(['Plan for May']);
});

const NOT_SAVED = 'Could not save that change. Please try again.';

/** The first `times` new names of the page get `held` as their answer: nothing until it is called, and then a refusal. */
async function refuseNames(page: Page, path: string, times: number, status = 503) {
  const held: (() => Promise<void>)[] = [];
  const messages: string[] = [];
  page.on('dialog', (dialog) => {
    messages.push(dialog.message());
    void dialog.accept();
  });
  await onRename(page, path, (route) => {
    if (held.length === times) return route.continue();
    held.push(() => route.fulfill({ status, json: { error: 'Not now' } }));
  });
  /** Refuses name number `i` (from 0) and waits for the message about it. */
  const refuse = async (i: number) => {
    await expect.poll(() => held.length).toBeGreaterThan(i);
    const before = messages.length;
    await held[i]();
    await expect.poll(() => messages.length).toBe(before + 1);
    expect(messages[before]).toBe(NOT_SAVED);
  };
  return { held, messages, refuse };
}

test('a name for a page in the sidebar that could not be saved is said to be so, and stays there to be sent again', async ({ page, request }) => {
  const { field, path, stored, rename } = await openTitled(page, request, 'a page');
  const { messages, refuse } = await refuseNames(page, path, 3);
  // Emptied, the page keeps its name.
  await renameInSidebar(page, 'Plan', ' ');
  await page.keyboard.press('Enter');
  await expect(renameField(page)).toHaveCount(0);

  await renameInSidebar(page, 'Plan', 'Plan for May');
  await page.keyboard.press('Enter');
  await refuse(0);
  await expect(renameField(page)).toHaveValue('Plan for May');
  // Whoever has gone on to write on the page is not interrupted.
  await expect(renameField(page)).not.toBeFocused();
  await expect(field).toHaveValue('Plan');

  // Given up: the old name, and nothing is sent.
  await renameField(page).press('Escape');
  await expect(renameField(page)).toHaveCount(0);
  await renameInSidebar(page, 'Plan');
  await expect(renameField(page)).toHaveValue('Plan');
  await expect(renameField(page)).toBeFocused();

  // Refused again, and changed before it is sent again.
  await renameField(page).fill('Plan for June');
  await field.click();
  await refuse(1);
  await renameField(page).fill('Plan for July');
  await renameField(page).press('Enter');
  await refuse(2);
  await expect(renameField(page)).toHaveValue('Plan for July');
  await renameField(page).press('Enter');
  await expect(field).toHaveValue('Plan for July');
  await expect(renameField(page)).toHaveCount(0);
  expect(await stored()).toBe('Plan for July');
  expect(messages).toHaveLength(3);

  // The next name is a first try again: it goes over whatever is stored.
  await rename('Their title');
  await renameInSidebar(page, 'Plan for July', 'Plan for August');
  await page.keyboard.press('Enter');
  await expect.poll(stored).toBe('Plan for August');
  expect(messages).toHaveLength(3);
});

test('a name in the sidebar that the server refuses waits in its field until it is changed or sent with Enter', async ({ page, request }) => {
  const { path, rename, stored } = await openTitled(page, request, 'a page');
  const { held, messages, refuse } = await refuseNames(page, path, 3, 403);
  await renameInSidebar(page, 'Plan', 'Plan for May');
  await titleField(page).click();
  await refuse(0);
  await leaveTab(page, 3);
  await renameField(page).click();
  await titleField(page).click();
  await expect(renameField(page)).toHaveValue('Plan for May');
  await renameField(page).focus();
  await leaveTab(page, 2);
  expect(held).toHaveLength(1);
  expect(messages).toHaveLength(1);

  // Enter sends it again, and it is said again.
  await renameField(page).press('Enter');
  await refuse(1);
  await expect(renameField(page)).toHaveValue('Plan for May');

  // Given up and typed anew, it is sent like any other: over whatever title there is.
  await renameField(page).press('Escape');
  await renameInSidebar(page, 'Plan', 'Plan for May');
  await titleField(page).click();
  await refuse(2);
  await renameField(page).press('Escape');
  await rename('Their title');
  await renameInSidebar(page, 'Plan', 'Plan for May');
  await titleField(page).click();
  await expect.poll(stored).toBe('Plan for May');
  await expect(renameField(page)).toHaveCount(0);
  expect(messages).toHaveLength(3);
});

test('a name in the sidebar that did not get through is sent again by leaving, but not over the new name of somebody else', async ({ page, request }) => {
  const { path, rename, stored } = await openTitled(page, request, 'a page');
  const { held, messages, refuse } = await refuseNames(page, path, 2);
  await renameInSidebar(page, 'Plan', 'Plan for May');
  await page.keyboard.press('Enter');
  await refuse(0);
  await leaveTab(page, 1);
  await expect.poll(() => held.length).toBe(2);
  await held[1]();
  await expect(renameField(page)).toHaveValue('Plan for May');
  expect(messages).toHaveLength(1);

  await rename('Their title');
  await leaveTab(page, 1);
  await expect.poll(() => messages.length).toBe(2);
  await leaveTab(page, 3);
  await expect(renameField(page)).toHaveValue('Plan for May');
  expect(messages).toEqual([NOT_SAVED, NOT_SAVED]);
  expect(await stored()).toBe('Their title');

  await renameField(page).press('Enter');
  await expect.poll(stored).toBe('Plan for May');
  await expect(renameField(page)).toHaveCount(0);
});

test('a name for a page in the sidebar that could not be saved is sent again when the tab is refreshed', async ({ page, request }) => {
  const { path, stored } = await openTitled(page, request, 'a page');
  const { refuse } = await refuseNames(page, path, 1);
  await renameInSidebar(page, 'Plan', 'Plan for May');
  await page.keyboard.press('Enter');
  await refuse(0);
  await expect(renameField(page)).toHaveValue('Plan for May');
  await page.reload();
  await expect.poll(stored).toBe('Plan for May');
});

test('a refused name in the sidebar is not sent by a refresh, nor by folding the page above it', async ({ page, request }) => {
  const { path, desk, stored } = await openTitled(page, request, 'a page');
  const { id } = await desk.post('/pages', { workspaceId: desk.workspaceId, parentId: path.split('/').pop(), title: 'Below' });
  await page.reload();
  const above = page.locator('.sidebar .page-row', { hasText: 'Plan' }).first();
  await above.getByRole('button', { name: 'Expand' }).click();
  const { held, refuse } = await refuseNames(page, `/pages/${id}`, 2, 403);
  await renameInSidebar(page, 'Below', 'Below in May');
  await page.keyboard.press('Enter');
  await refuse(0);
  await above.getByRole('button', { name: 'Collapse' }).click();
  await expect(renameField(page)).toHaveCount(0);
  await painted(page);
  expect(held).toHaveLength(1);

  await above.getByRole('button', { name: 'Expand' }).click();
  await renameInSidebar(page, 'Below', 'Below in June');
  await page.keyboard.press('Enter');
  await refuse(1);
  await page.unrouteAll();
  await page.reload();
  await expect(above).toBeVisible();
  expect((await desk.get<{ title: string }>(`/pages/${id}`)).title).toBe('Below');
  expect(await stored()).toBe('Plan');
});

test('a page in the sidebar can be renamed again while its last name is on the way', async ({ page, request }) => {
  const { field, path, stored } = await openTitled(page, request, 'a page');
  const { held, messages, refuse } = await refuseNames(page, path, 4);
  await renameInSidebar(page, 'Plan', 'First');
  await page.keyboard.press('Enter');
  await expect.poll(() => held.length).toBe(1);

  // The refusal comes in the middle of typing: what is typed stays.
  await renameInSidebar(page, 'Plan');
  await expect(renameField(page)).toHaveValue('First');
  await page.keyboard.press('End');
  await page.keyboard.type(' and more');
  await refuse(0);
  await expect(renameField(page)).toHaveValue('First and more');

  // Enter once more on the name that is on the way sends nothing, and the refusal still brings it back.
  await renameField(page).press('Enter');
  await expect.poll(() => held.length).toBe(2);
  await renameInSidebar(page, 'Plan');
  await renameField(page).press('Enter');
  await expect(renameField(page)).toHaveCount(0);
  await refuse(1);
  await expect(renameField(page)).toHaveValue('First and more');
  expect(held).toHaveLength(2);

  // Given up on the way: refused, it does not come back.
  await renameField(page).press('Enter');
  await expect.poll(() => held.length).toBe(3);
  await renameInSidebar(page, 'Plan');
  await renameField(page).press('Escape');
  await refuse(2);
  await painted(page);
  await expect(renameField(page)).toHaveCount(0);

  // The old name takes the place of a new one that is on the way.
  await renameInSidebar(page, 'Plan', 'Second');
  await renameField(page).press('Enter');
  await expect.poll(() => held.length).toBe(4);
  await renameInSidebar(page, 'Plan', 'Plan');
  const answered = page.waitForResponse((r) => r.request().method() === 'PATCH');
  await renameField(page).press('Enter');
  expect((await answered).request().postDataJSON()).toEqual({ title: 'Plan' });
  await expect(renameField(page)).toHaveCount(0);
  await expect(field).toHaveValue('Plan');
  expect(await stored()).toBe('Plan');
  expect(messages).toHaveLength(3);
});
