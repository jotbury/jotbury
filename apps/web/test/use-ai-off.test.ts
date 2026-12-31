import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { show, type FakeNode } from './react-page.ts';

// api.ts is written in a way that Node does not load. All the hook takes from it is the last answer of /auth/me.
let whoAmI: () => Promise<object>;
Object.assign(globalThis, { whoAmIHere: () => whoAmI() });
registerHooks({
  load: (url, context, next) =>
    url.endsWith('/src/api.ts') ? { format: 'module', source: 'export const api = { whoAmI: () => whoAmIHere() };', shortCircuit: true } : next(url, context),
});
const { useAiOff } = await import('../src/use-ai-off.ts');

const Probe = () => createElement('p', { title: useAiOff() ? 'off' : 'on or not known' });

/** Shows the probe while /auth/me has not answered yet. */
async function open() {
  let answer!: (me: object) => void;
  whoAmI = () => new Promise((done) => (answer = done));
  const { input, away } = await show(createElement(Probe));
  const probe: FakeNode = input();
  return { away, says: () => probe.attributes.get('title'), answer: (me: object) => act(async () => answer(me)) };
}

test('AI is there until the server has said that it is off', async () => {
  const { says, answer, away } = await open();
  assert.equal(says(), 'on or not known');
  await answer({ user: {}, aiOff: true });
  assert.equal(says(), 'off');
  await away();
});

test('AI stays when the server says nothing about it', async () => {
  const { says, answer, away } = await open();
  await answer({ user: {} });
  assert.equal(says(), 'on or not known');
  await away();
});

test('an answer that comes after the page was left changes nothing', async () => {
  const { says, answer, away } = await open();
  await away();
  await answer({ user: {}, aiOff: true });
  assert.equal(says(), 'on or not known');
});
