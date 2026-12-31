import { expect, type APIRequestContext, type BrowserContext, type Locator, type Page, type Request, type Route, type WebSocketRoute } from '@playwright/test';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser, okay, readGuestInviteToken, serverHasGuests, uniqueTitle, type TestUser } from '../helpers.ts';

/** A page of one-line paragraphs, and everything a test needs to compare the screen with the database. */
export interface SafePage {
  id: string;
  title: string;
  workspaceId: string;
  owner: TestUser;
}

type DocNode = { type: string; text?: string; content?: DocNode[]; attrs?: Record<string, unknown> };
export const line = (text: string): DocNode => ({ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) });
export const authz = (user: TestUser) => ({ Authorization: `Bearer ${user.accessToken}` });

export async function newSafePage(request: APIRequestContext, owner: TestUser, content: DocNode[] | null): Promise<SafePage> {
  const [workspace] = (await (await request.get('/api/workspaces', { headers: authz(owner) })).json()) as Array<{ id: string }>;
  const title = uniqueTitle('Plan');
  const res = await request.post('/api/pages', { headers: authz(owner), data: { workspaceId: workspace.id, title } });
  await okay(res);
  const { id } = (await res.json()) as { id: string };
  if (content) await firstDoc(request, owner, id, content);
  return { id, title, workspaceId: workspace.id, owner };
}

async function firstDoc(request: APIRequestContext, owner: TestUser, pageId: string, content: DocNode[]): Promise<void> {
  const data = { content: JSON.stringify({ type: 'doc', content }), pageId, type: 'doc' };
  const res = await request.post('/api/blocks', { headers: authz(owner), data });
  await okay(res);
}

async function docBlock(request: APIRequestContext, page: SafePage): Promise<{ id: string; version: number; content: string } | undefined> {
  const res = await request.get(`/api/pages/${page.id}/blocks`, { headers: authz(page.owner) });
  await okay(res);
  return ((await res.json()) as Array<{ id: string; type: string; version: number; content: string }>).find((b) => b.type === 'doc');
}

/** Writes the page the way another program or an open REST editor does. */
export async function saveOverRest(request: APIRequestContext, page: SafePage, content: DocNode[]): Promise<void> {
  const block = await docBlock(request, page);
  if (!block) return firstDoc(request, page.owner, page.id, content);
  const data = { content: JSON.stringify({ type: 'doc', content }), baseVersion: block.version };
  const res = await request.patch(`/api/blocks/${block.id}`, { headers: authz(page.owner), data });
  await okay(res);
}

export async function storedDoc(request: APIRequestContext, page: SafePage): Promise<DocNode> {
  const block = await docBlock(request, page);
  return block ? (JSON.parse(block.content) as DocNode) : { type: 'doc', content: [] };
}

const textOf = (node: DocNode): string => node.text ?? (node.content ?? []).map(textOf).join('');

/** The text of every top-level block in the database, blank ones left out. */
export async function storedLines(request: APIRequestContext, page: SafePage): Promise<string[]> {
  return ((await storedDoc(request, page)).content ?? []).map(textOf).filter((text) => text !== '');
}

/**
 * `screen` says that everything is saved, and the server has it. Only then is the server asked. For a wait of half a minute in
 * steps of a tenth of a second (stopTime): that would be 300 questions, and a server takes no more in a minute from a person.
 */
export async function savedAs(screen: Page, request: APIRequestContext, page: SafePage, done: (lines: string[]) => boolean): Promise<boolean> {
  return (await saveStatus(screen).textContent()) === 'Saved' && done(await storedLines(request, page));
}

/** A page that a visitor without an account has opened through its public link that allows editing. */
export async function openEditLink(page: Page, request: APIRequestContext, content: DocNode[] | null): Promise<SafePage & { link: string }> {
  const shared = await newSafePage(request, await newUser(request, 'Olive Owner'), content);
  const res = await request.post(`/api/pages/${shared.id}/share`, { headers: authz(shared.owner), data: { permission: 'edit' } });
  await okay(res);
  const link = `/p/${((await res.json()) as { token: string }).token}`;
  await openLink(page, link);
  return { ...shared, link };
}

export async function openLink(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await expect(page.getByText('You can edit this page')).toBeVisible();
}

export const bodyOf = (page: Page): Locator => page.locator('.ProseMirror').first();

/** The text of every top-level block on the screen, blank ones and the name tags on other people's carets left out. */
export async function shownLines(page: Page): Promise<string[]> {
  const blocks = await bodyOf(page).locator(':scope > *').evaluateAll((all) => {
    // Not taken out of the text afterwards: a tag in the middle of a line leaves line breaks there.
    const withoutTags = new CSSStyleSheet();
    withoutTags.replaceSync('.collaboration-cursor__label { display: none !important; }');
    const before = document.adoptedStyleSheets;
    document.adoptedStyleSheets = [...before, withoutTags];
    const texts = all.map((block) => (block as HTMLElement).innerText);
    document.adoptedStyleSheets = before;
    return texts;
  });
  return blocks.map((text) => text.trim()).filter((text) => text !== '');
}

/** 'the same', or where the first difference is. Playwright keeps what a comparison prints until the end of the run, so no whole pages. */
export function compared(found: string[], wanted: string[]): string {
  const at = Array.from({ length: Math.max(found.length, wanted.length) }).findIndex((_, i) => found[i] !== wanted[i]);
  if (at < 0) return 'the same';
  const [is = '', should = ''] = [found[at], wanted[at]];
  let same = 0;
  while (same < is.length && is[same] === should[same]) same++;
  const from = Math.max(0, same - 20);
  const part = (text: string) => `${JSON.stringify(text.slice(from, from + 80))} (${text.length} letters)`;
  return `line ${at + 1} of ${found.length}, wanted ${wanted.length} lines: from letter ${from + 1} on ${part(is)}, wanted ${part(should)}`;
}

/** Exactly these lines, in this order: nothing lost and nothing twice, on every screen and in the database. */
export async function expectLines(request: APIRequestContext, safePage: SafePage, screens: Page[], lines: string[]): Promise<void> {
  const onScreen = async (screen: Page) => compared(await shownLines(screen), lines);
  for (const screen of screens) await expect.poll(() => onScreen(screen), { message: 'on the screen' }).toBe('the same');
  await expect.poll(async () => compared(await storedLines(request, safePage), lines), { message: 'in the database', timeout: 10_000 }).toBe('the same');
  for (const screen of screens) expect(await onScreen(screen), 'still on the screen once it is stored').toBe('the same');
}

/** The list of a guest looks the same, and its names have another class. */
export async function clickInSidebar(page: Page, title: string): Promise<void> {
  await page.locator('.sidebar .page-row').filter({ hasText: title }).first().locator('.page-name, .search-hit-name').click();
}

/** What the pages of a browser have asked the server and not got an answer to yet, from the first openAs on. */
const unanswered = new WeakMap<BrowserContext, Set<Request>>();

function watchAnswers(context: BrowserContext): void {
  if (unanswered.has(context)) return;
  const waiting = new Set<Request>();
  unanswered.set(context, waiting);
  context.on('request', (request) => waiting.add(request));
  context.on('requestfinished', (request) => waiting.delete(request));
  context.on('requestfailed', (request) => waiting.delete(request));
}

/**
 * Keeps a request on its way until `through`. It is not one whose answer the time waits for (stopTime). When the tab is closed
 * meanwhile the browser lets go of it, and now and then it still reaches the server: see nextSaveHangs.
 */
export async function holdRequest(page: Page, request: Request, through: Promise<void>): Promise<void> {
  const waiting = unanswered.get(page.context());
  waiting?.delete(request);
  await through;
  waiting?.add(request);
}

/**
 * The next save of this page gets no answer. It never leaves the browser, whatever becomes of the tab, or it is stored and only
 * the answer is missing. The returned function says whether there has been one.
 */
export async function nextSaveHangs(page: Page, how: 'never sent' | 'stored'): Promise<() => Promise<boolean>> {
  await page.evaluate(([saves, sent]) => {
    const real = window.fetch;
    window.fetch = (...asked) => {
      if ((asked[1]?.method ?? 'GET') === 'GET' || !saves.test(String(asked[0]))) return real(...asked);
      window.fetch = real;
      if (sent) void real(...asked);
      document.documentElement.dataset.saveHangs = 'yes';
      return new Promise(() => {});
    };
  }, [SAVES, how === 'stored'] as const);
  return () => page.evaluate(() => document.documentElement.dataset.saveHangs === 'yes');
}

export async function openAs(page: Page, user: TestUser, safePage: SafePage): Promise<void> {
  watchAnswers(page.context());
  await loginViaUi(page, user);
  await clickInSidebar(page, safePage.title);
}

export const expectEditable = (page: Page) => expect(bodyOf(page)).toHaveAttribute('contenteditable', 'true');
export const expectFrozen = (page: Page) => expect(bodyOf(page)).toHaveAttribute('contenteditable', 'false');
export const saveStatus = (page: Page): Locator => page.locator('.save-status');

/**
 * With the page's clock installed: moves its time on, a second at a time so that answers get through in between, until
 * `done`. Minutes without a connection then take a moment.
 */
export async function passTimeUntil(page: Page, done: () => Promise<boolean>): Promise<void> {
  await expect
    .poll(async () => {
      await page.clock.runFor(1_000);
      return done();
      // Often enough for the longest wait before a new attempt to connect, 30 s.
    }, { intervals: [250], timeout: 20_000 })
    .toBe(true);
}

/**
 * Somebody else is live on the page, and would have to start over for a save over REST. So the words wait up to half a minute
 * for live editing. This moves the time of `page` on until they are stored.
 */
export async function untilSavedBesideOthers(page: Page): Promise<void> {
  await page.clock.install();
  await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saved');
}

/**
 * From here on only the test moves the page's clock. The returned function moves it on until `done`, which is told how
 * much time has passed, and returns that in ms. The clock stands still while the page waits for an answer of the server:
 * the time is what a person waits for the app itself, however slow the server or this machine is.
 */
export async function stopTime(page: Page): Promise<(done: (passed: number) => Promise<boolean>) => Promise<number>> {
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  return async (done) => {
    let passed = 0;
    await expect
      .poll(async () => {
        if (await done(passed)) return true;
        if (unanswered.get(page.context())!.size > 0) return false;
        passed += 100;
        await page.clock.runFor(100);
        return false;
      }, { intervals: [20], timeout: 20_000 })
      .toBe(true);
    return passed;
  };
}

/**
 * How the page can be typed in now. Between the two the page changes from one editor to the next, and what is typed in
 * that moment waits (type-ahead.spec.ts): a test about something else, that types after such a change, waits for it too.
 */
export async function editedOver(page: Page): Promise<'live' | 'REST' | null> {
  return bodyOf(page).evaluate((el) => {
    const { editor } = el as unknown as { editor?: PageEditor };
    if (!editor?.isEditable) return null;
    return editor.extensionManager.extensions.some((extension) => extension.name === 'collaboration') ? 'live' : 'REST';
  });
}

/** Live editing is back and the page can be typed in. The words put into the document are sent too: that takes a moment of the page's clock. */
export async function backLive(page: Page): Promise<void> {
  await passTimeUntil(page, async () => (await editedOver(page)) === 'live');
  await page.clock.runFor(100);
}

export async function untilOver(page: Page, how: 'live' | 'REST', timeout = 15_000): Promise<void> {
  await expect.poll(() => editedOver(page), { timeout }).toBe(how);
}

interface YDocument {
  getXmlFragment(name: string): { get(index: number): { setAttribute(name: string, value: string): void } };
}
export interface PageEditor {
  isEditable: boolean;
  view: { dispatch(transaction: unknown): void; focus(): void };
  state: { selection: { from: number }; tr: { insertText(text: string, at: number): unknown }; doc: { content: { size: number }; descendants(visit: (node: { isTextblock: boolean; textContent: string; nodeSize: number; content: { size: number } }, at: number) => void): void } };
  commands: { setTextSelection(at: number): void; insertContentAt(at: number, node: unknown): void; deleteRange(range: { from: number; to: number }): void };
  extensionManager: { extensions: Array<{ name: string; options: { document: YDocument } }> };
}

/** Puts the caret at the start or end of the line with this text (null: at the end of the page), and the focus there. */
export async function putCaret(page: Page, text: string | null, side: 'start' | 'end'): Promise<void> {
  await bodyOf(page).evaluate((el, [wanted, where]) => {
    const { editor } = el as unknown as { editor: PageEditor };
    let at = editor.state.doc.content.size;
    editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent === wanted) at = pos + 1 + (where === 'end' ? node.content.size : 0);
    });
    editor.commands.setTextSelection(at);
    // Not el.focus(): on a busy machine the editor then takes the start of the page, where the browser puts the caret, for
    // the choice of the person.
    editor.view.focus();
  }, [text, side] as const);
}

/**
 * Puts the caret at the end of the line that begins with `start`, in the text as it is at that moment, and returns the line;
 * null when the page cannot be typed in. For a page that changes by itself: putCaret would not find the line any more, and
 * take the end of the page.
 */
export async function goOnIn(page: Page, start: string): Promise<string | null> {
  return bodyOf(page).evaluate((el, wanted) => {
    const { editor } = el as unknown as { editor?: PageEditor };
    if (!editor?.isEditable) return null;
    let line: string | null = null;
    editor.state.doc.descendants((node, pos) => {
      if (line !== null || !node.isTextblock || !node.textContent.startsWith(wanted)) return;
      line = node.textContent;
      editor.commands.setTextSelection(pos + 1 + node.content.size);
      editor.view.focus();
    });
    return line;
  }, start);
}

/** Puts an empty line above the line with this text, and the caret in it. */
export async function emptyLineAbove(page: Page, text: string): Promise<void> {
  await bodyOf(page).evaluate((el, wanted) => {
    const { editor } = el as unknown as { editor: PageEditor };
    let at = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent === wanted) at = pos;
    });
    editor.commands.insertContentAt(at, { type: 'paragraph' });
    editor.commands.setTextSelection(at + 1);
    editor.view.focus();
  }, text);
}

/** Puts the caret at the end of the page and types there. */
export async function typeAtEnd(page: Page, text: string): Promise<void> {
  await expectEditable(page);
  await putCaret(page, null, 'end');
  await page.keyboard.type(text);
}

/** Adds blocks at the end of the page in one go, as pasting does. */
export async function insertAtEnd(page: Page, content: DocNode[]): Promise<void> {
  await bodyOf(page).evaluate((el, nodes) => {
    const { editor } = el as unknown as { editor: PageEditor };
    editor.commands.insertContentAt(editor.state.doc.content.size, nodes);
  }, content);
}

/** The same one block at a time, as if typed. The editor measures only larger insertions, so this can go over its limits. */
export async function insertOneByOne(page: Page, content: DocNode[]): Promise<void> {
  await bodyOf(page).evaluate((el, nodes) => {
    const { editor } = el as unknown as { editor: PageEditor };
    for (const node of nodes) editor.commands.insertContentAt(editor.state.doc.content.size, node);
  }, content);
}

/** Takes all lines that start with this text off the page, from the first to the last of them, in one step. */
export async function removeLines(page: Page, start: string): Promise<void> {
  await bodyOf(page).evaluate((el, wanted) => {
    const { editor } = el as unknown as { editor: PageEditor };
    const found: Array<{ from: number; to: number }> = [];
    editor.state.doc.descendants((node, at) => {
      if (node.isTextblock && node.textContent.startsWith(wanted)) found.push({ from: at, to: at + node.nodeSize });
    });
    editor.commands.deleteRange({ from: found[0].from, to: found.at(-1)!.to });
  }, start);
}

/** Types a new last line. */
export async function typeLine(page: Page, text: string): Promise<void> {
  await typeAtEnd(page, '');
  await page.keyboard.press('Enter');
  await page.keyboard.type(text);
}

/**
 * Adds words at the end of the page, on a new line or behind the last one, and in the same moment something the server
 * refuses in a live session: an attribute it does not know. The editor cannot make one, so it is written into the live
 * document beside the words. Over REST there are only the words.
 */
export async function addRefused(page: Page, where: 'on a new line' | 'behind the last line', text: string): Promise<void> {
  await expect.poll(() => bodyOf(page).evaluate((el, [place, words]) => {
    const { editor } = el as unknown as { editor?: PageEditor };
    if (!editor?.isEditable) return false;
    const end = editor.state.doc.content.size;
    if (place === 'on a new line') editor.commands.insertContentAt(end, { type: 'paragraph', content: [{ type: 'text', text: words }] });
    else editor.view.dispatch(editor.state.tr.insertText(words, end - 1));
    const live = editor.extensionManager.extensions.find((extension) => extension.name === 'collaboration');
    live?.options.document.getXmlFragment('default').get(0).setAttribute('madeUp', 'x');
    return true;
  }, [where, text] as const)).toBe(true);
}

async function letIn(request: APIRequestContext, safePage: SafePage, role: 'editor' | 'commenter' | 'viewer', user: TestUser): Promise<void> {
  const res = await request.post(`/api/workspaces/${safePage.workspaceId}/invites`, { headers: authz(safePage.owner), data: { email: user.email, role } });
  await okay(res);
  await acceptWorkspaceInviteFromInbox(request, user);
}

export async function memberOf(request: APIRequestContext, safePage: SafePage, role: 'editor' | 'commenter' | 'viewer', name: string): Promise<TestUser> {
  const user = await newUser(request, name);
  await letIn(request, safePage, role, user);
  return user;
}

/**
 * A page, its owner, and someone else of the workspace. Side by side where it can be: on a slow server the preparation
 * takes most of the time that a test has.
 */
export async function pageOfTwo(request: APIRequestContext, content: DocNode[] | null, names: [string, string], role: 'editor' | 'viewer' = 'editor') {
  // The owner first: the app starts with the oldest of the two workspaces that the other one then has.
  const owner = await newUser(request, names[0]);
  const [plan, other] = await Promise.all([newSafePage(request, owner, content), newUser(request, names[1])]);
  await letIn(request, plan, role, other);
  return { plan, owner, other };
}

/** Someone from outside the workspace, let in to these pages. Without guests on the server it is a member. */
export async function outsiderOf(request: APIRequestContext, safePages: SafePage[], name: string): Promise<TestUser> {
  if (!(await serverHasGuests(request, safePages[0].owner))) return memberOf(request, safePages[0], 'editor', name);
  const user = await newUser(request, name);
  for (const safePage of safePages) await letInAsGuest(request, safePage, 'editor', user);
  return user;
}

/** Someone from outside the workspace, let in to this one page. Only on a server with guests on. */
export async function guestOf(request: APIRequestContext, safePage: SafePage, role: 'editor' | 'commenter' | 'viewer', name: string): Promise<TestUser> {
  const user = await newUser(request, name);
  await letInAsGuest(request, safePage, role, user);
  return user;
}

async function letInAsGuest(request: APIRequestContext, safePage: SafePage, role: 'editor' | 'commenter' | 'viewer', user: TestUser): Promise<void> {
  const invited = await request.post(`/api/pages/${safePage.id}/guests`, { headers: authz(safePage.owner), data: { email: user.email, role } });
  await okay(invited);
  const data = { token: readGuestInviteToken({ email: user.email, pageId: safePage.id }) };
  const accepted = await request.post('/api/guest-invites/accept', { headers: authz(user), data });
  await okay(accepted);
}

/**
 * A guest-only account (member nowhere): invited as a guest to `pageId` and registered through that invite. The invite
 * link is only ever mailed (WH-04), so the token is read from the server's database (readGuestInviteToken).
 */
export async function guestOnlyUser(request: APIRequestContext, owner: TestUser, pageId: string, role: string, name: string): Promise<TestUser> {
  const email = `e2e-guest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const inv = await request.post(`/api/pages/${pageId}/guests`, { headers: authz(owner), data: { email, role } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  const token = readGuestInviteToken({ email });
  const password = 'e2e-guest-pass-only';
  const res = await request.post('/api/auth/accept-invite', { data: { token, name, password } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const data = (await res.json()) as { user: { id: string }; accessToken: string; refreshToken: string };
  return { email, password, name, userId: data.user.id, accessToken: data.accessToken, refreshToken: data.refreshToken };
}

/** At the sign-in form; such an account has no workspace, and so none of what loginViaUi waits for. */
export async function loginGuest(page: Page, user: TestUser): Promise<void> {
  await page.getByPlaceholder('Email').fill(user.email);
  await page.getByPlaceholder('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByLabel('Shared with me')).toBeVisible();
}

/** What the browser can reach. Installed before the page is opened. */
export class Network {
  private down: false | 'offline' | 'restarting' | 'no live editing' | 'live editing hangs' | 'live editing says nothing' = false;
  private readonly sockets = new Set<{ page: WebSocketRoute; server: WebSocketRoute }>();
  private readonly stalled = new Set<WebSocketRoute>();
  /** Live sessions the server let in, counting from 1. */
  opened = 0;
  /** Edits handed to the server. It deals with them in order, so with anything that comes later after them. */
  edits = 0;
  /** The bytes of each of them. */
  sizes: number[] = [];
  /** Whole documents the server has sent, as its answer to a browser that asked for one. */
  answers = 0;
  /** Set to a list: what the server sends of the document waits in it, as a large page does on a slow line. */
  slow: Array<() => void> | null = null;
  /** Set to a list: edits on their way to the server wait in it. */
  held: Array<() => void> | null = null;
  /** What the browser sends to the live session arrives this many ms late. */
  late = 0;
  /** The connection drops, in this way, with the next edit still on its way to the server. */
  dropAtNextEdit: Exclude<Network['down'], false> | null = null;

  static async on(page: Page): Promise<Network> {
    const net = new Network();
    await page.routeWebSocket(/\/api\/collab\//, (ws) => {
      if (net.down === 'live editing hangs') return;
      if (net.down && net.down !== 'live editing says nothing') {
        void ws.close({ code: 4000, reason: 'test: no network' });
        return;
      }
      let letIn = false;
      const pair = { page: ws, server: ws.connectToServer() };
      net.sockets.add(pair);
      const silent = net.down;
      ws.onMessage((message) => {
        if (net.stalled.has(ws)) return;
        // The first two numbers of a message: 0 is the document, and 2 an edit of it.
        const edit = typeof message !== 'string' && message[0] === 0 && message[1] === 2;
        if (edit && net.dropAtNextEdit) {
          const as = net.dropAtNextEdit;
          net.dropAtNextEdit = null;
          return net.drop(as);
        }
        if (edit && net.held) {
          net.held.push(() => {
            pair.server.send(message);
            net.edits += 1;
            net.sizes.push(message.length);
          });
          return;
        }
        if (net.late) setTimeout(() => pair.server.send(message), net.late);
        else pair.server.send(message);
        if (!edit) return;
        net.edits += 1;
        net.sizes.push(message.length);
      });
      pair.server.onMessage((message) => {
        if (net.stalled.has(ws)) return;
        if (typeof message === 'string') {
          if (!letIn) net.opened += 1;
          letIn = true;
          ws.send(message);
        } else {
          if (message[0] === 0 && message[1] === 1) net.answers += 1;
          if (net.slow) net.slow.push(() => ws.send(message));
          else if (!silent) ws.send(message);
        }
      });
      ws.onClose((code, reason) => {
        net.sockets.delete(pair);
        void pair.server.close({ code: code === 1005 ? 1000 : code, reason });
      });
    });
    await page.route(/\/api\//, (route) => {
      if (net.down === 'offline') return route.abort('internetdisconnected');
      if (net.down === 'restarting') return route.fulfill({ status: 502, body: 'bad gateway' });
      return route.fallback();
    });
    return net;
  }

  /**
   * Every connection drops at once and nothing gets through: 'offline' as without network, 'restarting' as behind the
   * tunnel. 'no live editing': everything but live sessions gets through, as behind some company networks. 'live editing
   * hangs': the same, but a new session is not refused, only never answered. 'live editing says nothing': it lets the
   * browser in, and the document never comes.
   */
  async drop(as: Exclude<Network['down'], false> = 'offline'): Promise<void> {
    this.down = as;
    for (const pair of [...this.sockets]) {
      this.sockets.delete(pair);
      await pair.server.close({ code: 4000, reason: 'test: connection lost' });
      await pair.page.close({ code: 4000, reason: 'test: connection lost' });
    }
  }

  restore(): void {
    this.down = false;
  }

  /** Tells the browser this, as if the server had said it. */
  say(message: object): void {
    for (const { page } of this.sockets) page.send(JSON.stringify(message));
  }

  /** Hands this message to the browser, as if the server had sent it. */
  deliver(message: Buffer): void {
    for (const { page } of this.sockets) page.send(message);
  }

  /** Hands this message to the server, as if the browser had sent it. */
  send(message: Buffer): void {
    for (const { server } of this.sockets) server.send(message);
  }

  /** The sessions there are now stay open, and nothing gets through them any more, either way. New ones work. */
  stall(): void {
    for (const { page, server } of this.sockets) {
      this.stalled.add(page);
      // The browser does not hear either that the server has closed it.
      server.onClose(() => {});
    }
  }

  /** The edits that wait in `held` go on to the server, and so do all later ones. */
  letGo(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const send of held) send();
  }
}

export const READS = /\/api\/pages\/[^/]+\/blocks$/;
export const SAVES = /\/api\/blocks(\/[^/]+)?$/;
export const TICKET = '**/api/collab/ticket';

/** Answers matching requests with `status` (0: the network fails) until the returned function is called; counts them. */
export async function failRequests(
  page: Page,
  url: string | RegExp,
  status: number,
  methods?: string[],
): Promise<{ count: () => number; stop: () => Promise<void> }> {
  let count = 0;
  const handler = async (route: Route) => {
    if (methods && !methods.includes(route.request().method())) return route.fallback();
    count += 1;
    if (status === 0) return route.abort('internetdisconnected');
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: 'test failure' }) });
  };
  await page.route(url, handler);
  return { count: () => count, stop: () => page.unroute(url, handler) };
}
