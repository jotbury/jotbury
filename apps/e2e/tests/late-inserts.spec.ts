import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import { pickSlashItem } from './editor-helpers.ts';
import { bodyOf, line, Network, newSafePage, openAs, putCaret, saveOverRest, shownLines, storedDoc, untilOver, type SafePage } from './live-page.ts';

// What the server has to make first goes into the text only when it answers: a file, a bookmark, a database, a page, words of
// the AI. The page can have got a new document, and with it another editor, by then. Pictures: pictures.spec.ts.

const TEXT = ['First', 'Second', 'Third'];
const file = (name: string, mimeType: string, content: string) => ({ name, mimeType, buffer: Buffer.from(content, 'latin1') });

async function upload(page: Page, name: string, chosen: ReturnType<typeof file>): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await pickSlashItem(page, name.toLowerCase(), name);
  await (await chooser).setFiles(chosen);
}

interface Kind {
  /** The request whose answer the text waits for. */
  request: RegExp;
  add: (page: Page) => Promise<void>;
  /** In place of the server's answer. */
  answer?: object;
  /** What is in the text then. AI words go to the end of the page when the caret is not in the text. */
  becomes: string[];
  notAdded: string | null;
}

const FILES = /\/api\/pages\/[^/]+\/files$/;
const KINDS: Record<string, Kind> = {
  'a file': { request: FILES, add: (page) => upload(page, 'File', file('a.txt', 'text/plain', 'hello')), becomes: ['First', 'Second', 'fileBlock', 'Third'], notAdded: 'Could not upload that file.' },
  'a video': { request: FILES, add: (page) => upload(page, 'Video', file('a.mp4', 'video/mp4', '\0\0\0\x18ftypmp42\0\0\0\0mp42isom')), becomes: ['First', 'Second', 'video', 'Third'], notAdded: 'Could not upload that file.' },
  'a sound': { request: FILES, add: (page) => upload(page, 'Audio', file('a.mp3', 'audio/mpeg', 'ID3\x03\0\0\0\0\0\0')), becomes: ['First', 'Second', 'audio', 'Third'], notAdded: 'Could not upload that file.' },
  'a bookmark': {
    request: /\/link-preview/,
    answer: { url: 'https://example.com/', title: 'Example', description: '', image: '', siteName: '' },
    add: async (page) => {
      await pickSlashItem(page, 'bookmark', 'Bookmark');
      await page.getByLabel('URL').fill('https://example.com/');
      await page.keyboard.press('Enter');
    },
    becomes: ['First', 'Second', 'bookmark', 'Third'],
    notAdded: 'Could not fetch link preview.',
  },
  'a database': {
    request: /\/databases$/,
    add: async (page) => {
      await pickSlashItem(page, 'database', 'Database');
      await page.getByRole('menuitem', { name: 'Table start empty' }).click();
    },
    becomes: ['First', 'Second', 'databaseView', 'Third'],
    notAdded: 'Could not create the database.',
  },
  'an answer of the AI': {
    request: /\/ai\/generate$/,
    answer: { text: 'Answer', action: 'ask' },
    add: async (page) => {
      await pickSlashItem(page, 'ask', 'Ask AI');
      await page.getByLabel('Ask AI prompt').fill('Say something');
      await page.keyboard.press('Enter');
    },
    becomes: ['First', 'Second', 'Third', 'Answer'],
    // The panel closes with the page, and the question with it.
    notAdded: null,
  },
};

/** The caret is on an empty line below "Second". */
async function opened(page: Page, request: APIRequestContext) {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, TEXT.map(line));
  const other = await newSafePage(request, ann, [line('Other')]);
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  await untilOver(page, 'live');
  await putCaret(page, 'Second', 'end');
  await page.keyboard.press('Enter');
  const told: string[] = [];
  page.on('dialog', (dialog) => {
    told.push(dialog.message());
    void dialog.accept();
  });
  return { plan, other, net, told };
}

/** The server does what is asked, and its answer waits. The returned function waits for that, and what it returns lets the answer through. */
async function slowly(page: Page, url: RegExp, answer?: object): Promise<() => Promise<() => Promise<void>>> {
  const waiting: Array<() => Promise<void>> = [];
  await page.route(url, async (route) => {
    if (!answer && route.request().method() !== 'POST') return route.fallback();
    const given = answer ? { json: answer } : { response: await route.fetch() };
    waiting.push(() => route.fulfill(given));
  });
  return async () => {
    await expect.poll(() => waiting.length).toBe(1);
    return waiting[0];
  };
}

async function getNewDocument(page: Page, request: APIRequestContext, plan: SafePage, net: Network): Promise<void> {
  const before = net.opened;
  // Longer than the two seconds in which somebody who is typing is asked.
  await page.waitForTimeout(2_500);
  await saveOverRest(request, plan, ['New', ...TEXT].map(line));
  await expect.poll(() => net.opened).toBeGreaterThan(before);
  await expect.poll(() => shownLines(page)).toEqual(['New', ...TEXT]);
  await untilOver(page, 'live');
}

/** The lines that are stored, and what is no line by its type. */
const lines = async (request: APIRequestContext, plan: SafePage) =>
  ((await storedDoc(request, plan)).content ?? [])
    .map(({ type, content }) => (type === 'paragraph' ? (content ?? []).map(({ text }) => text).join('') : type))
    .filter((text) => text !== '');

const expectStored = (request: APIRequestContext, plan: SafePage, wanted: string[]) =>
  expect.poll(() => lines(request, plan), { timeout: 10_000 }).toEqual(wanted);

async function openOther(page: Page, other: SafePage): Promise<void> {
  // The dialog for a bookmark covers the page.
  await page.keyboard.press('Escape');
  await page.locator('.sidebar .page-row').filter({ hasText: other.title }).first().locator('.page-name').click();
  await expect(page.getByLabel('Page title')).toHaveValue(other.title);
  await untilOver(page, 'live');
}

for (const [name, { request: url, add, answer, becomes, notAdded }] of Object.entries(KINDS)) {
  test(`${name}, and nothing happens meanwhile`, async ({ page, request }) => {
    const { plan, told } = await opened(page, request);
    if (answer) await page.route(url, (route) => route.fulfill({ json: answer }));
    await add(page);
    await expectStored(request, plan, becomes);
    // The person goes on writing behind it.
    await expect(bodyOf(page)).toBeFocused();
    await page.keyboard.type('next');
    await expect.poll(async () => (await lines(request, plan)).join(' '), { timeout: 10_000 }).toContain(`${becomes.at(name.includes('AI') ? -1 : 2)}${name.includes('AI') ? '' : ' '}next`);
    expect(told).toEqual([]);
  });

  test(`${name}, and the page gets a new document before the answer is there`, async ({ page, request }) => {
    const { plan, net, told } = await opened(page, request);
    const asked = await slowly(page, url, answer);
    await add(page);
    const finish = await asked();
    await getNewDocument(page, request, plan, net);
    await finish();
    await expectStored(request, plan, ['New', ...becomes]);
    expect(told).toEqual([]);
  });

  test(`${name}, and the page is left before the answer is there`, async ({ page, request }) => {
    const { plan, other, told } = await opened(page, request);
    const asked = await slowly(page, url, answer);
    await add(page);
    const finish = await asked();
    await openOther(page, other);
    await finish();
    if (notAdded) await expect.poll(() => told).toEqual([notAdded]);
    else await page.waitForTimeout(500);
    expect(told).toEqual(notAdded ? [notAdded] : []);
    expect(await lines(request, other)).toEqual(['Other']);
    expect(await lines(request, plan)).toEqual(TEXT);
  });
}

test('a new page below this one, and this one gets a new document before it is made: the link to it is there', async ({ page, request }) => {
  const { plan, net } = await opened(page, request);
  const asked = await slowly(page, /\/api\/pages$/);
  await pickSlashItem(page, 'page', 'Page');
  const finish = await asked();
  await getNewDocument(page, request, plan, net);
  await finish();
  await expectStored(request, plan, ['New', 'First', 'Second', 'pageLink', 'Third']);
  await expect(page.getByLabel('Page title')).not.toHaveValue(plan.title);
});

test('a link to a page, and this one gets a new document while the person looks for it: no other line is touched', async ({ page, request }) => {
  const { plan, other, net } = await opened(page, request);
  await pickSlashItem(page, 'link to page', 'Link to page');
  await getNewDocument(page, request, plan, net);
  await page.locator('.page-picker-item').filter({ hasText: other.title }).click();
  await expectStored(request, plan, ['New', 'First', 'Second', 'pageLink', 'Third']);
  await expect(bodyOf(page)).toBeFocused();
});
