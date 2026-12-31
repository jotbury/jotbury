import { type APIRequestContext, type Page, type Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { chooseWorkspaceMenuItem, newUser, okay } from '../helpers.ts';
import { pickSlashItem } from './editor-helpers.ts';
import {
  authz, bodyOf, expectFrozen, line, Network, newSafePage, openAs, pageOfTwo, putCaret, saveOverRest, shownLines, storedDoc, untilOver, type SafePage,
} from './live-page.ts';

// A picture is uploaded first and goes into the text afterwards. Until then the page can have got another editor: whenever it
// goes live or away from it, or the server has a new document for it. The picture goes where the person was writing, or they
// are told that it did not work.

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const DOT = { name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG, 'base64') };
const UPLOAD = /\/api\/pages\/[^/]+\/images$/;
const TEXT = ['First', 'Second', 'Third'];

type How = 'dropped' | 'pasted' | 'chosen in the slash menu' | 'chosen in the right-click menu';
const WAYS: How[] = ['dropped', 'pasted', 'chosen in the slash menu', 'chosen in the right-click menu'];

/** The person's caret is at the end of "Second". */
async function add(page: Page, how: How): Promise<void> {
  if (how === 'dropped' || how === 'pasted') {
    await bodyOf(page).evaluate((el, [png, event]) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], 'dot.png', { type: 'image/png' }));
      const { left, top } = el.querySelector('p')!.getBoundingClientRect();
      const init = { bubbles: true, cancelable: true, clientX: left + 5, clientY: top + 5 };
      el.dispatchEvent(event === 'dropped' ? new DragEvent('drop', { ...init, dataTransfer: data }) : new ClipboardEvent('paste', { ...init, clipboardData: data }));
    }, [PNG, how]);
    return;
  }
  const chooser = page.waitForEvent('filechooser');
  if (how === 'chosen in the slash menu') {
    await page.keyboard.press('Enter');
    await pickSlashItem(page, 'image', 'Image');
  } else {
    await bodyOf(page).getByText('Second').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Image…' }).click();
  }
  await (await chooser).setFiles(DOT);
}

async function opened(page: Page, request: APIRequestContext) {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, TEXT.map(line));
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  await untilOver(page, 'live');
  await putCaret(page, 'Second', 'end');
  return { ann, plan, net, told: heard(page) };
}

/** What the person is told from here on. */
function heard(page: Page): string[] {
  const told: string[] = [];
  page.on('dialog', (dialog) => {
    told.push(dialog.message());
    void dialog.accept();
  });
  return told;
}

/** From here on the server takes a picture, and its answer waits. The returned function waits for one, and what that returns lets it through. */
async function slowUploads(page: Page): Promise<() => Promise<() => Promise<void>>> {
  const waiting: Array<() => Promise<void>> = [];
  await page.route(UPLOAD, async (route: Route) => {
    const response = await route.fetch();
    waiting.push(() => route.fulfill({ response }));
  });
  return async () => {
    await expect.poll(() => waiting.length).toBe(1);
    return waiting.pop()!;
  };
}

const kinds = async (request: APIRequestContext, plan: SafePage) => ((await storedDoc(request, plan)).content ?? []).map(({ type, content }) => (type === 'image' ? 'picture' : (content ?? []).map(({ text }) => text).join('').trim()));

/** On the screen and stored, below "Second", once. */
async function expectPicture(page: Page, request: APIRequestContext, plan: SafePage, lines = TEXT): Promise<void> {
  await expect(bodyOf(page).locator('img')).toHaveCount(1);
  const wanted = lines.flatMap((text) => (text === 'Second' ? [text, 'picture'] : [text]));
  await expectStored(request, plan, wanted);
}

const expectStored = (request: APIRequestContext, plan: SafePage, wanted: string[]) =>
  expect.poll(async () => (await kinds(request, plan)).filter((kind) => kind !== ''), { timeout: 10_000 }).toEqual(wanted);

for (const how of WAYS) {
  test(`a picture is ${how}: on a live page, over REST, and live again`, async ({ page, request }) => {
    test.setTimeout(60_000);
    const { plan, net, told } = await opened(page, request);
    const pictures = bodyOf(page).locator('img');
    await add(page, how);
    await expectPicture(page, request, plan);

    await net.drop('no live editing');
    await untilOver(page, 'REST');
    await putCaret(page, 'Second', 'end');
    await add(page, how);
    await expect(pictures).toHaveCount(2);

    net.restore();
    await untilOver(page, 'live');
    await putCaret(page, 'Second', 'end');
    await add(page, how);
    await expect(pictures).toHaveCount(3);
    await expect.poll(async () => (await kinds(request, plan)).filter((kind) => kind === 'picture').length, { timeout: 10_000 }).toBe(3);
    expect(told).toEqual([]);
  });

  test(`a picture is ${how}, and the page gets a new document before it is uploaded: it goes where the person was`, async ({ page, request }) => {
    const { plan, net, told } = await opened(page, request);
    const uploading = await slowUploads(page);
    await add(page, how);
    const finish = await uploading();
    const before = net.opened;
    await page.waitForTimeout(2_500);
    await saveOverRest(request, plan, ['New', ...TEXT].map(line));
    await expect.poll(() => net.opened).toBeGreaterThan(before);
    await expect.poll(() => shownLines(page)).toEqual(['New', ...TEXT]);
    await untilOver(page, 'live');
    await finish();
    await expectPicture(page, request, plan, ['New', ...TEXT]);
    expect(told).toEqual([]);
  });
}

test('a picture is uploaded while the page cannot be typed in: it goes in once REST has the page', async ({ page, request }) => {
  const { plan, net, told } = await opened(page, request);
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  await net.drop('no live editing');
  await expectFrozen(page);
  await finish();
  await page.waitForTimeout(500);
  await expect(bodyOf(page).locator('img')).toHaveCount(0);
  await untilOver(page, 'REST');
  await expectPicture(page, request, plan);
  expect(told).toEqual([]);
});

test('a picture is dropped over REST, and the page is live again before it is uploaded', async ({ page, request }) => {
  const { plan, net, told } = await opened(page, request);
  await net.drop('no live editing');
  await untilOver(page, 'REST');
  await putCaret(page, 'Second', 'end');
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  net.restore();
  await untilOver(page, 'live');
  await finish();
  await expectPicture(page, request, plan);
  expect(told).toEqual([]);
});

test('the person has gone on to a title when the picture is uploaded into a new document: it goes where they were in the text', async ({ page, request }) => {
  const { plan, net } = await opened(page, request);
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  await page.locator('.page-title-input').click();
  const before = net.opened;
  await saveOverRest(request, plan, ['New', ...TEXT].map(line));
  await expect.poll(() => net.opened).toBeGreaterThan(before);
  await expect.poll(() => shownLines(page)).toEqual(['New', ...TEXT]);
  await untilOver(page, 'live');
  await finish();
  await expectPicture(page, request, plan, ['New', ...TEXT]);
});

test('the person writes in the title when the picture is uploaded: it goes in, and the keyboard stays with the title', async ({ page, request }) => {
  const { plan, told } = await opened(page, request);
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  const title = page.getByLabel('Page title');
  await title.fill('');
  await title.pressSequentially('Holi');
  await finish();
  await expect(bodyOf(page).locator('img')).toHaveCount(1);
  await page.waitForTimeout(200);
  await page.keyboard.type('days');
  await expect(title).toHaveValue('Holidays');
  await expectPicture(page, request, plan);
  expect(told).toEqual([]);
});

test('the person writes a comment when the picture is uploaded: it goes in, and the keyboard stays with the comment', async ({ page, request }) => {
  const { plan, told } = await opened(page, request);
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  await page.getByRole('button', { name: 'Toggle comments' }).click();
  const comment = page.getByPlaceholder('Add a comment… Type @ to mention');
  await comment.click();
  await page.keyboard.type('Looks');
  await finish();
  await expect(bodyOf(page).locator('img')).toHaveCount(1);
  await page.waitForTimeout(200);
  await page.keyboard.type(' good');
  await expect(comment).toHaveValue('Looks good');
  await expectPicture(page, request, plan);
  expect(told).toEqual([]);
});

test('the page is left before the picture is uploaded: it goes into no other page, and the person is told', async ({ page, request }) => {
  const { plan, other, told } = await openedOfTwo(page, request);
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  await openPage(page, other);
  await expect.poll(() => shownLines(page)).toEqual(['Other']);
  await finish();
  await expect.poll(() => told).toEqual(['Could not upload that image.']);
  await expect(page.locator('.ProseMirror img')).toHaveCount(0);
  expect(await kinds(request, other)).toEqual(['Other']);
  expect(await kinds(request, plan)).toEqual(TEXT);
});

/** There is another page to go to. */
async function openedOfTwo(page: Page, request: APIRequestContext) {
  const first = await opened(page, request);
  const other = await newSafePage(request, first.ann, [line('Other')]);
  await page.reload();
  await openPage(page, first.plan);
  await putCaret(page, 'Second', 'end');
  return { ...first, other };
}

async function openPage(page: Page, plan: SafePage): Promise<void> {
  await page.locator('.sidebar .page-row').filter({ hasText: plan.title }).first().locator('.page-name').click();
  await expect(page.getByLabel('Page title')).toHaveValue(plan.title);
  await untilOver(page, 'live');
}

test('the page is locked before the picture is uploaded: it stays as it is, and the person is told', async ({ page, request }) => {
  const { plan, owner, other } = await pageOfTwo(request, TEXT.map(line), ['Ann Owner', 'Ben Editor']);
  await openAs(page, other, plan);
  await untilOver(page, 'live');
  await putCaret(page, 'Second', 'end');
  const told = heard(page);
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  await okay(await request.patch(`/api/pages/${plan.id}`, { headers: authz(owner), data: { locked: true } }));
  await expectFrozen(page);
  await finish();
  await expect.poll(() => told).toEqual(['Could not upload that image.']);
  await expect(bodyOf(page).locator('img')).toHaveCount(0);
  expect(await kinds(request, plan)).toEqual(TEXT);
});

test('the person logs out before the picture is uploaded: whoever is at the sign-in form is told nothing', async ({ page, request }) => {
  const { plan, told } = await opened(page, request);
  const uploading = await slowUploads(page);
  await add(page, 'dropped');
  const finish = await uploading();
  await chooseWorkspaceMenuItem(page, 'Log out');
  await expect(page.getByPlaceholder('Email')).toBeVisible();
  await finish();
  await page.waitForTimeout(1_000);
  expect(told).toEqual([]);
  expect(await kinds(request, plan)).toEqual(TEXT);
});

/** Pastes text with a picture from a web page, which the server has to fetch first. The returned function lets it answer. */
async function pasteFromWeb(page: Page, request: APIRequestContext, plan: SafePage): Promise<() => void> {
  let fetched = () => {};
  const isFetched = new Promise<void>((resolve) => (fetched = resolve));
  let asked = false;
  await page.route(/\/images\/from-url$/, async (route) => {
    asked = true;
    await isFetched;
    const sent = await request.post(`/api/pages/${plan.id}/images`, { headers: authz(plan.owner), multipart: { file: DOT } });
    await route.fulfill({ response: sent });
  });
  await bodyOf(page).evaluate((el) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', '<p>Pasted</p><img src="https://example.com/a.png">');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => asked).toBe(true);
  return fetched;
}

test('text with a picture is pasted from a web page, and the page gets a new document before the picture is fetched: both are there', async ({ page, request }) => {
  const { plan, net, told } = await opened(page, request);
  const fetched = await pasteFromWeb(page, request, plan);
  const before = net.opened;
  await page.waitForTimeout(2_500);
  await saveOverRest(request, plan, ['New', ...TEXT].map(line));
  await expect.poll(() => net.opened).toBeGreaterThan(before);
  await expect.poll(() => shownLines(page)).toEqual(['New', ...TEXT]);
  await untilOver(page, 'live');
  fetched();
  await expect(bodyOf(page).locator('img')).toHaveCount(1);
  await expectStored(request, plan, ['New', 'First', 'Second', 'Pasted', 'picture', 'Third']);
  expect(told).toEqual([]);
});

test('the page is left before the picture of a pasted text is fetched: the person is told', async ({ page, request }) => {
  const { plan, other, told } = await openedOfTwo(page, request);
  const fetched = await pasteFromWeb(page, request, plan);
  await openPage(page, other);
  fetched();
  await expect.poll(() => told).toEqual(['Could not upload that image.']);
  expect(await kinds(request, other)).toEqual(['Other']);
  expect(await kinds(request, plan)).toEqual(TEXT);
});
