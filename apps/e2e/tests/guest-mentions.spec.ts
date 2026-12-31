import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { chooseWorkspaceMenuItem, newUser, serverHasGuests, type TestUser } from '../helpers.ts';
import {
  authz, bodyOf, clickInSidebar, editedOver, expectEditable, expectLines, guestOf, line, memberOf, Network, newSafePage, openAs, outsiderOf, putCaret, type SafePage,
  saveOverRest, storedDoc, storedLines, typeAtEnd, typeLine, untilOver,
} from './live-page.ts';

// The server refuses page links and mentions on a page that a guest can reach. Until 2026-12-25 the editor of a member offered
// them there all the same: the mention that was picked, and all that was typed after it, was gone without a word. Now they are
// not offered, and one that gets there all the same is taken out, with the words around it still on the page.
// With guests off no page has a guest, and the same steps check that everything is offered as before.

const people = (page: Page) => page.getByRole('listbox', { name: 'Mention suggestions' });
const slashItem = (page: Page, name: string) => page.locator('.slash-menu').getByRole('menuitem', { name, exact: true });
const question = (page: Page) => page.getByText('Someone else changed this page');

/** Piet edits a page of Olive's workspace on which Gus is a guest, when the server has guests. */
async function shared(request: APIRequestContext, content: Parameters<typeof newSafePage>[2] = [line('Keep this text')]) {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, content);
  const piet = await memberOf(request, plan, 'editor', 'Piet Colleague');
  const guests = await serverHasGuests(request, owner);
  const gus = guests ? await guestOf(request, plan, 'viewer', 'Gus Guest') : null;
  return { owner, plan, piet, guests, gus };
}

async function open(page: Page, user: TestUser, plan: SafePage): Promise<void> {
  await openAs(page, user, plan);
  await expectEditable(page);
  await untilOver(page, 'live');
}

/** Types "@Olive" and picks that name. */
async function mentionOlive(page: Page): Promise<void> {
  await page.keyboard.type('@Olive');
  await people(page).getByRole('option', { name: 'Olive Owner' }).click();
}

/** These lines are stored, without the names in mentions, and there is a mention only where the page may hold one. */
async function expectStored(request: APIRequestContext, page: Page, plan: SafePage, lines: string[], guests: boolean): Promise<void> {
  await expect.poll(() => storedLines(request, plan), { timeout: 10_000 }).toEqual(lines);
  expect(JSON.stringify(await storedDoc(request, plan)).includes('"mention"')).toBe(!guests);
  await expect(bodyOf(page).locator('.edit2-mention-user')).toHaveCount(guests ? 0 : 1);
  if (guests) await expectLines(request, plan, [page], lines);
  await expect(question(page)).toHaveCount(0);
}

const removeGuest = async (request: APIRequestContext, plan: SafePage, guest: TestUser) => {
  const res = await request.delete(`/api/pages/${plan.id}/access/grants/${guest.userId}`, { headers: authz(plan.owner) });
  expect(res.ok(), await res.text()).toBeTruthy();
};

test('"@" and "/" offer a member nothing that the page cannot hold, and what they type is stored', async ({ page, request }) => {
  const { plan, piet, guests } = await shared(request);
  await open(page, piet, plan);
  await typeLine(page, 'Ask @Olive');
  if (!guests) await expect(people(page)).toBeVisible();
  else {
    await expectLines(request, plan, [page], ['Keep this text', 'Ask @Olive']); // the list would have been there long ago
    await expect(people(page)).toHaveCount(0);
    await page.keyboard.type(' about the plan before we go');
    await expectLines(request, plan, [page], ['Keep this text', 'Ask @Olive about the plan before we go']);
  }
  await page.keyboard.press('Escape');

  await typeLine(page, '/');
  await expect(slashItem(page, 'To-do list')).toBeVisible();
  for (const name of ['Page', 'Link to page', 'Database']) await expect(slashItem(page, name), name).toHaveCount(guests ? 0 : 1);
  await expect(slashItem(page, 'Image')).toHaveCount(1);
});

test('an empty page with a guest offers no sub-page to start with', async ({ page, request }) => {
  const { plan, piet, guests } = await shared(request, null);
  await open(page, piet, plan);
  const chips = page.locator('.empty-chips');
  await expect(chips.getByRole('button', { name: 'Image' })).toBeVisible();
  await expect(chips.getByRole('button', { name: 'Page' })).toHaveCount(guests ? 0 : 1);
});

test('the page gets its first guest while a member edits it, and loses the last one: the lists follow, and an open one closes', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Keep this text')]);
  const piet = await memberOf(request, plan, 'editor', 'Piet Colleague');
  await open(page, piet, plan);
  await typeLine(page, 'Ask @Olive');
  await expect(people(page)).toBeVisible();
  if (!(await serverHasGuests(request, owner))) {
    const res = await request.post(`/api/pages/${plan.id}/guests`, { headers: authz(owner), data: { email: 'nobody@example.com', role: 'viewer' } });
    expect(res.status(), 'guests are off').toBe(404);
    return;
  }
  const gus = await guestOf(request, plan, 'viewer', 'Gus Guest');
  await expect(people(page)).toHaveCount(0);
  await expectEditable(page);
  await putCaret(page, 'Ask @Olive', 'end');
  await page.keyboard.type(' Owner');
  await expectLines(request, plan, [page], ['Keep this text', 'Ask @Olive Owner']);
  await expect(people(page)).toHaveCount(0);

  await removeGuest(request, plan, gus);
  await typeLine(page, 'Ask ');
  // The word of the server is on its way.
  await expect.poll(async () => {
    await page.keyboard.type('@');
    const offered = await people(page).isVisible();
    if (!offered) await page.keyboard.press('Backspace');
    return offered;
  }).toBe(true);
  await page.keyboard.type('Olive');
  await people(page).getByRole('option', { name: 'Olive Owner' }).click();
  await expect.poll(async () => JSON.stringify(await storedDoc(request, plan))).toContain(owner.userId);
});

test('a list that is open closes when the server says that the page takes no links any more', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Keep this text')]);
  const net = await Network.on(page);
  await open(page, owner, plan);
  await typeLine(page, 'Ask @Olive');
  await expect(people(page)).toBeVisible();
  net.say({ type: 'readOnly', readOnly: false, linksRefused: true });
  await expect(people(page)).toHaveCount(0);
  net.say({ type: 'readOnly', readOnly: false });
  await expect(people(page)).toBeVisible();
  await page.keyboard.press('Escape');

  await typeLine(page, '/link to');
  await slashItem(page, 'Link to page').click();
  const picker = page.locator('.page-picker');
  await expect(picker).toBeVisible();
  net.say({ type: 'readOnly', readOnly: false, linksRefused: true });
  await expect(picker).toHaveCount(0);
  await expectEditable(page);
});

for (const over of ['live', 'REST'] as const) test(`a guest is offered no mention either, also when nobody has said that the page takes none (${over})`, async ({ page, request }) => {
  const plan = await newSafePage(request, await newUser(request, 'Olive Owner'), [line('Keep this text')]);
  const guests = await serverHasGuests(request, plan.owner);
  const gwen = await outsiderOf(request, [plan], 'Gwen Guest');
  const net = await Network.on(page);
  if (over === 'REST') await net.drop('no live editing');
  await openAs(page, gwen, plan);
  await untilOver(page, over);
  if (over === 'live') net.say({ type: 'readOnly', readOnly: false });
  await typeLine(page, 'Ask @');
  await expect(people(page)).toHaveCount(guests ? 0 : 1);
  await expect.poll(async () => (await storedLines(request, plan)).at(-1)).toBe('Ask @');
});

test('a mention that gets on the page all the same: it goes, and every word around it stays', async ({ page, request }) => {
  const { plan, piet, guests } = await shared(request);
  const net = await Network.on(page);
  await open(page, piet, plan);
  net.say({ type: 'readOnly', readOnly: false }); // as before the page had a guest
  await typeLine(page, 'Ask ');
  await mentionOlive(page);
  await page.keyboard.type('about the plan before we go', { delay: 20 });
  await expectStored(request, page, plan, ['Keep this text', 'Ask  about the plan before we go'], guests);
  expect(net.opened, 'only a refusal gives the page a new connection').toBe(guests ? 2 : 1);
  expect(await editedOver(page)).toBe('live');
  await page.keyboard.type(', and after');
  await expect.poll(async () => (await storedLines(request, plan)).at(-1)).toMatch(/before we go, and after$/);
});

for (const how of ['pasted', 'dropped'] as const) test(`a mention and a page link that are ${how} become plain text, and an empty line`, async ({ page, request }) => {
  const { owner, plan, piet, guests } = await shared(request);
  const net = await Network.on(page);
  await open(page, piet, plan);
  await typeLine(page, 'Below');
  const mention = `<span data-type="mention" data-mention-kind="user" data-mention-id="${owner.userId}" data-mention-label="Olive Owner">@Olive Owner</span>`;
  await bodyOf(page).evaluate((el, [event, html]) => {
    const data = new DataTransfer();
    data.setData('text/html', html);
    data.setData('text/plain', 'Ask');
    const { right, top, height } = el.lastElementChild!.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, clientX: right - 5, clientY: top + height / 2 };
    el.dispatchEvent(event === 'dropped' ? new DragEvent('drop', { ...init, dataTransfer: data }) : new ClipboardEvent('paste', { ...init, clipboardData: data }));
  }, [how, `<p>Ask ${mention} soon</p><div data-page-link="${plan.id}"></div><p>End</p>`] as const);
  await expect.poll(async () => (await storedLines(request, plan)).at(-1)).toBe('End');
  const stored = JSON.stringify(await storedDoc(request, plan));
  if (guests) {
    expect(await storedLines(request, plan)).toEqual(['Keep this text', 'BelowAsk @Olive Owner soon', 'End']);
    expect(stored).not.toMatch(/mention|pageLink/);
    expect(net.opened, 'nothing was refused').toBe(1);
  } else expect(stored).toMatch(/mention.*pageLink/);
  await expect(bodyOf(page)).toContainText('Ask @Olive Owner soon');
});

test('without live editing the first save is refused: the words are saved without the mention, and no more are offered', async ({ page, request }) => {
  const { plan, piet, guests } = await shared(request);
  const net = await Network.on(page);
  await net.drop('no live editing');
  await openAs(page, piet, plan);
  await untilOver(page, 'REST');
  await typeLine(page, 'Ask ');
  await mentionOlive(page);
  await page.keyboard.type('about the plan', { delay: 20 });
  await expectStored(request, page, plan, ['Keep this text', 'Ask  about the plan'], guests);
  await page.keyboard.type(' and @Olive');
  await expect(people(page)).toHaveCount(guests ? 0 : 1);
  await expect(question(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('ControlOrMeta+z');
    if (guests) await expect(bodyOf(page), `undone ${i + 1} times`).not.toContainText('Olive Owner');
  }
  await expect(bodyOf(page)).not.toContainText('Ask');
});

for (const how of ['goes to another page', 'logs out'] as const) test(`without live editing a member picks a mention and ${how} at once: the words are saved without it`, async ({ page, request }) => {
  const { owner, plan, piet, guests } = await shared(request);
  const other = await newSafePage(request, owner, [line('Another page')]);
  const net = await Network.on(page);
  await net.drop('no live editing');
  await openAs(page, piet, plan);
  await untilOver(page, 'REST');
  await typeLine(page, 'Ask ');
  await mentionOlive(page);
  await page.keyboard.type('about it');
  if (how === 'logs out') {
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect(page.getByPlaceholder('Password')).toBeVisible();
  } else {
    await clickInSidebar(page, other.title);
    await expect(page).toHaveURL(new RegExp(other.id));
  }
  await expect.poll(() => storedLines(request, plan)).toEqual(['Keep this text', 'Ask  about it']);
  expect(JSON.stringify(await storedDoc(request, plan)).includes('"mention"')).toBe(!guests);
});

/** What Piet has written of the page, in its history. */
async function keptOf(request: APIRequestContext, plan: SafePage, piet: TestUser): Promise<string> {
  const read = async (path: string) => (await request.get(`/api/pages/${plan.id}/versions${path}`, { headers: authz(plan.owner) })).json();
  const { items } = (await read('?limit=50')) as { items: Array<{ id: string; author: { id: string } }> };
  const own = items.filter(({ author }) => author.id === piet.userId);
  return JSON.stringify(await Promise.all(own.map(async ({ id }) => ((await read(`/${id}`)) as { content: unknown }).content)));
}

test('somebody else has saved the same line before the mention is: the words wait in the history without it, and "Keep mine" saves them', async ({ page, request }) => {
  const { plan, piet, guests } = await shared(request);
  const net = await Network.on(page);
  await net.drop('no live editing');
  await openAs(page, piet, plan);
  await untilOver(page, 'REST');
  await saveOverRest(request, plan, [line('Keep this text by Olive')]);
  await typeAtEnd(page, ' Ask ');
  await mentionOlive(page);
  await page.keyboard.type('about it');
  await expect(question(page)).toBeVisible();
  await expect.poll(() => keptOf(request, plan, piet)).toContain('about it');
  await page.keyboard.type(' and more');
  await expect.poll(() => keptOf(request, plan, piet), { timeout: 10_000 }).toContain('about it and more');
  expect((await keptOf(request, plan, piet)).includes('"mention"')).toBe(!guests);
  expect(await storedLines(request, plan)).toEqual(['Keep this text by Olive']);
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await expectStored(request, page, plan, ['Keep this text Ask  about it and more'], guests);
});
