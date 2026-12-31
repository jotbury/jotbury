import type { Page } from '@playwright/test';
import { expect } from './fixtures.ts';
import type { Network } from './live-page.ts';

// A page that has become slow with edits that are cheap one by one. It then gets a new live document (rooms.ts, renewSoon).

const number = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...number(Math.floor(n / 128))]);

/** Yjs' own format: very many (deleted) letters at one and the same place. Small, and seconds of work for whoever takes it in. */
export function lettersAtOnePlace(letters: number): number[][] {
  const me = number(ID);
  const aside = Buffer.from('aside');
  const parts = [[4, 1, aside.length, ...aside, 1, 120]];
  for (let i = 0; i < letters; i++) parts.push([0x81, ...me, ...number(i), 1]);
  for (let i = 0; i < letters; i++) parts.push([0xc1, ...me, 0, ...me, ...number(letters - i), 1]);
  return parts;
}
const ID = 4_000_000_001;
/** An edit made of these parts, `before` of which have been sent already. */
export function edit(parts: number[][], before = 0): Buffer {
  const update = [1, ...number(parts.length), ...number(ID), ...number(before), ...parts.flat(), 0];
  return Buffer.from([0, 2, ...number(update.length), ...update]);
}

/** Many cheap edits from `eve`, until the page has become slow, and `page` is told that it gets a new document. */
export async function untilSlow(eve: Network, page: Page): Promise<void> {
  const parts = lettersAtOnePlace(5_000);
  eve.send(edit(parts.slice(0, 5_001)));
  let told = false;
  const frozen = page.waitForFunction(() => document.querySelector('.ProseMirror')?.getAttribute('contenteditable') === 'false', null, { timeout: 60_000 });
  void frozen.then(() => (told = true), () => {});
  for (let at = 5_001; at < parts.length && !told; at += 200) {
    eve.send(edit(parts.slice(at, at + 200), at));
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await frozen;
}

/** ... and until the browser of `net` has it. */
export async function makeSlow(eve: Network, net: Network, page: Page): Promise<void> {
  const { opened } = net;
  await untilSlow(eve, page);
  await expect.poll(() => net.opened, { message: 'a new document', timeout: 20_000 }).toBeGreaterThan(opened);
}
