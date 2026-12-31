import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import { expectLines, line, newSafePage, openAs, shownLines, typeLine, untilOver } from './live-page.ts';

// Right after somebody has come to a page the server asks the database once more whether they may be there. When there is no
// answer it sends them away, but not for good (1013): the browser has to come back without the page being loaded again.

const TEXT = ['Keep this text', 'And this line'];

/** The first live session ends that way, and what the person sent in it does not count, as on the server. */
async function sentAwayOnce(page: Page, when: 'at once' | 'later') {
  const visits = { sessions: 0, end: async () => {} };
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    const server: WebSocketRoute = ws.connectToServer();
    visits.sessions += 1;
    if (visits.sessions > 1) return;
    let over = false;
    visits.end = async () => {
      over = true;
      await server.close({ code: 1000, reason: 'test: over' });
      await ws.close({ code: 1013, reason: 'access check failed' });
    };
    ws.onMessage((message) => {
      // The first two numbers of a message: 0 is the document, and 2 an edit of it.
      const edit = typeof message !== 'string' && message[0] === 0 && message[1] === 2;
      if (!edit && !over) server.send(message);
    });
    server.onMessage((message) => {
      if (over) return;
      ws.send(message);
      if (when === 'at once' && typeof message === 'string') void visits.end();
    });
  });
  return visits;
}

for (const when of ['at once', 'later'] as const) {
  test(`the server could not check somebody who has just come (sent away ${when}): they are live again by themselves, and every word is stored`, async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, TEXT.map(line));
    const visits = await sentAwayOnce(page, when);
    let loaded = 0;
    await openAs(page, owner, plan);
    page.on('load', () => (loaded += 1));
    await untilOver(page, 'live');
    const lines = [...TEXT];
    if (when === 'later') {
      await typeLine(page, 'typed before');
      lines.push('typed before');
      await visits.end();
    }
    await expect.poll(() => visits.sessions).toBe(2);
    await untilOver(page, 'live');
    expect(await shownLines(page)).toEqual(lines);
    await typeLine(page, 'typed afterwards');
    await expectLines(request, plan, [page], [...lines, 'typed afterwards']);
    expect(loaded).toBe(0);
    expect(visits.sessions).toBe(2);
  });
}
