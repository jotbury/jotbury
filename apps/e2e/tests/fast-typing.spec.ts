import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

// Regression: every keystroke used to send a document update plus a cursor update, so typing faster than
// about 15 characters a second made the server close the collaboration socket ("rate limit exceeded", 4008).
// The editor then froze for the reconnect delay and dropped the keystrokes typed meanwhile. 300 characters at
// 5 ms each (200 a second) must all arrive in the editor and be saved.
//
// The assertions are exactly as strict as before. When one fails, the failure message and attachments say what
// was lost (expected vs actual text, characters lost, where they first differ, the saved copy, and what the
// collaboration websocket did), so an intermittent failure on a slow box can be diagnosed from its report.

/** Index of the first character where the two strings differ, or -1 when one is a prefix of the other and equal. */
function firstDifference(expected: string, actual: string): number {
  const n = Math.min(expected.length, actual.length);
  for (let i = 0; i < n; i++) if (expected[i] !== actual[i]) return i;
  return expected.length === actual.length ? -1 : n;
}

/** Every text run in a stored page body (the body is a ProseMirror document stored as a JSON string). */
function savedText(blocksJson: string): string {
  const runs: string[] = [];
  const re = /\\?"text\\?":\s*\\?"((?:[^"\\]|\\\\)*)/g;
  for (const m of blocksJson.matchAll(re)) runs.push(m[1]);
  return runs.join('');
}

test('fast typing keeps every character and the saved copy matches', async ({ page, request }, testInfo) => {
  const user = await newUser(request);
  const title = uniqueTitle('Fast Typing');
  const body = 'abcdefghij'.repeat(30);

  // What the collaboration socket did, with times relative to the start of typing.
  const socketLog: string[] = [];
  let typingStartedAt = Date.now();
  const at = () => `+${Date.now() - typingStartedAt}ms`;
  page.on('websocket', (ws) => {
    socketLog.push(`${at()} websocket opened ${ws.url().replace(/token=[^&]*/, 'token=…')}`);
    ws.on('close', () => socketLog.push(`${at()} websocket closed`));
    ws.on('socketerror', (e) => socketLog.push(`${at()} websocket error ${String(e)}`));
  });

  await loginViaUi(page, user);
  await createPageViaUi(page, title);
  const editor = page.locator('.ProseMirror');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await editor.click();
  typingStartedAt = Date.now();
  await page.keyboard.type(body, { delay: 5 });
  socketLog.push(`${at()} finished typing`);

  try {
    await expect(editor).toHaveText(body);
  } catch (error) {
    const actual = (await editor.innerText().catch(() => '(editor unreadable)')).replace(/\n$/, '');
    const report = {
      expectedLength: body.length,
      actualLength: actual.length,
      charactersLost: body.length - actual.length,
      firstDifferenceAt: firstDifference(body, actual),
      expected: body,
      actual,
      socketLog,
    };
    await testInfo.attach('editor-text-mismatch.json', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
    throw new Error(
      `editor text differs after typing: expected ${report.expectedLength} characters, found ${report.actualLength} ` +
        `(${report.charactersLost} lost, first difference at index ${report.firstDifferenceAt}); ` +
        `actual="${actual.slice(0, 400)}"; socket: ${socketLog.join(' | ')}`,
      { cause: error },
    );
  }

  const headers = { Authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const pages = (await (
    await request.get(`/api/pages?workspaceId=${workspaces[0].id}&all=1`, { headers })
  ).json()) as Array<{ id: string; title: string }>;
  const created = pages.find((p) => p.title === title);
  expect(created).toBeDefined();

  const readSaved = async () => (await request.get(`/api/pages/${created!.id}/blocks`, { headers })).text();
  try {
    await expect.poll(readSaved, { timeout: 15_000 }).toContain(body);
  } catch (error) {
    const saved = await readSaved();
    const text = savedText(saved);
    const report = {
      expectedLength: body.length,
      savedTextLength: text.length,
      charactersMissingFromSavedCopy: body.length - text.length,
      firstDifferenceAt: firstDifference(body, text),
      savedText: text,
      savedRaw: saved.slice(0, 4000),
      socketLog,
    };
    await testInfo.attach('saved-copy-mismatch.json', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
    throw new Error(
      `the saved copy does not contain what was typed after 15 s: expected ${report.expectedLength} characters, ` +
        `saved text has ${report.savedTextLength} (first difference at index ${report.firstDifferenceAt}); ` +
        `saved="${text.slice(0, 400)}"; socket: ${socketLog.join(' | ')}`,
      { cause: error },
    );
  }
});
