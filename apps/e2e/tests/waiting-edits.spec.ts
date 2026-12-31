import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser, serverHasGuests } from '../helpers.ts';
import { bodyOf, expectEditable, expectLines, guestOf, line, memberOf, newSafePage, openAs, storedDoc, typeAtEnd } from './live-page.ts';

// Someone sends content that the server refuses, made so that it waits for the next key a chosen person presses. That
// person must notice nothing: no question, no letter lost, no new connection, however often it is tried.

const CONFLICT = 'Someone else changed this page while you were editing.';

const number = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...number(Math.floor(n / 128))]);
const text = (s: string): number[] => [...number(s.length), ...Buffer.from(s)];
type Id = [client: number, clock: number];

/** Yjs' own format: a space behind a character that does not exist yet, then an element behind the page's last block. */
function trap(me: number, next: Id, lastBlock: Id, name: string, attribute?: [name: string, value: string]): Buffer {
  const parts = [
    [0x84, ...next.flatMap(number), ...text(' ')],
    [0x87, ...lastBlock.flatMap(number), 3, ...text(name)],
    ...(attribute ? [[0x28, 0, ...number(me), 1, ...text(attribute[0]), 1, 119, ...text(attribute[1])]] : []),
  ];
  const update = [1, parts.length, ...number(me), 0, ...parts.flat(), 0];
  return Buffer.from([0, 2, ...number(update.length), ...update]);
}

/** What anybody on the page can see: the id each person writes with, how far they are, and the page's last block. */
const look = (page: Page) =>
  bodyOf(page).evaluate((el) => {
    type Item = { id: { client: number; clock: number }; length: number; right: Item | null };
    type Doc = { clientID: number; store: { clients: Map<number, Item[]> }; getXmlFragment(name: string): { _start: Item } };
    const { editor } = el as unknown as { editor: { extensionManager: { extensions: Array<{ name: string; options: { document: Doc } }> } } };
    const doc = editor.extensionManager.extensions.find((extension) => extension.name === 'collaboration')!.options.document;
    const last = doc.store.clients.get(doc.clientID)?.at(-1);
    let block = doc.getXmlFragment('default')._start;
    while (block.right) block = block.right;
    return { me: doc.clientID, next: last ? last.id.clock + last.length : 0, lastBlock: [block.id.client, block.id.clock] as [number, number] };
  });

/** The live sessions of a page. `asked`: how often the server has asked for what is missing, which it does when something waits. */
async function liveSessions(page: Page) {
  const sessions = { opened: [] as WebSocketRoute[], asked: 0 };
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    const server = ws.connectToServer();
    sessions.opened.push(server);
    server.onMessage((message) => {
      if (typeof message !== 'string' && message[0] === 0 && message[1] === 0) sessions.asked += 1;
      ws.send(message);
    });
  });
  return sessions;
}

for (const kind of ['content the server refuses', 'a page link, on a page shared with a guest'] as const) {
  test(`${kind} waits for the next key of somebody, again and again: they notice nothing`, async ({ page, browser, request }) => {
    const link = kind !== 'content the server refuses';
    test.setTimeout(90_000);
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, [line('Bob: ')]);
    const bob = await memberOf(request, plan, 'editor', 'Bob Editor');
    const guests = await serverHasGuests(request, owner);
    if (link && guests) await guestOf(request, plan, 'viewer', 'Greta Guest');
    const refused = !link || guests;
    const bobs = await liveSessions(page);
    await openAs(page, bob, plan);
    let typed = 'Bob: ';
    const type = async (words: string) => {
      await typeAtEnd(page, words);
      typed += words;
    };
    await type('0');
    const stored = async () => JSON.stringify(await storedDoc(request, plan));
    for (const round of refused ? [1, 2, 3] : [1]) {
      const other = await (await browser.newContext()).newPage();
      const eves = await liveSessions(other);
      await openAs(other, await memberOf(request, plan, 'editor', `Eve ${round}`), plan);
      await expectEditable(other);
      await expect.poll(() => bodyOf(other).innerText()).toContain(typed);
      const [{ me, next, lastBlock }, eve] = [await look(page), await look(other)];
      const asked = eves.asked;
      eves.opened[0].send(trap(eve.me, [me, next], lastBlock, link ? 'pageLink' : 'script', link ? ['pageId', plan.id] : undefined));
      await expect.poll(() => eves.asked, { message: 'it waits' }).toBeGreaterThan(asked);
      await type(` round ${round}`);
      if (refused) await expect.poll(stored).toContain(typed);
      // Guests off: the link is content like any other. It comes in, with the space that Eve has put somewhere behind his next letter.
      else await expect.poll(async () => (await stored()).replaceAll(' ', '')).toContain('"Bob:0round1"}]},{"type":"pageLink"');
      await other.context().close();
    }
    if (refused) await expectLines(request, plan, [page], [typed]);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    expect(bobs.opened, 'connections').toHaveLength(1);
    expect(/script|pageLink/.test(await stored()), 'what Eve sent is there').toBe(!refused);
  });
}
