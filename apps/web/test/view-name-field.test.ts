import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { page, show, turnTab } from './react-page.ts';
import type { DatabaseView } from '../src/api.ts';
import type { TypedTitle } from '../src/typed-title.ts';
import { ViewNameField } from '../src/databases/ViewNameField.ts';

const refusal = Object.assign(new Error('refused'), { status: 400 });

/** The name field of the view "Board". `answer`: what becomes of a name that is sent. */
async function open(answer: 'stored' | 'refused' | 'on its way') {
  const sent: string[] = [];
  const closed: string[] = [];
  const server = { answer };
  const field = await show(
    createElement(ViewNameField, {
      view: { id: 'v1', name: 'Board' } as DatabaseView,
      onRename: async (viewId: string, name: string, typed: TypedTitle) => {
        assert.equal(viewId, 'v1');
        sent.push(name);
        if (server.answer === 'refused') typed.failed(name, refusal);
        return server.answer === 'stored';
      },
      onClose: (viewId: string) => void closed.push(viewId),
    }),
  );
  return { ...field, server, sent, closed };
}

test('the field shows the name and has the keyboard; the typed name is sent when it is left, and it closes once that is stored', async () => {
  const { input, type, does, sent, closed } = await open('stored');
  assert.deepEqual([input().value, input().attributes.get('aria-label')], ['Board', 'Rename view']);
  assert.ok(page.activeElement === input(), 'one can type at once');
  await type('Plans');
  await does('keydown', { key: 's' });
  assert.deepEqual([input().value, sent, closed], ['Plans', [], []], 'typing alone sends nothing');
  await does('focusout');
  assert.deepEqual([sent, closed], [['Plans'], ['v1']]);
});

test('a name that was not changed, or was emptied, closes the field and nothing is sent: the view keeps its name', async () => {
  for (const texts of [['Boards', 'Board'], [''], ['  ']]) {
    const { type, does, away, sent, closed } = await open('stored');
    for (const text of texts) await type(text);
    await does('focusout');
    await away();
    assert.deepEqual([sent, closed[0]], [[], 'v1'], JSON.stringify(texts));
  }
});

test('Escape gives the typed name up: it is not sent, not even as the field goes away', async () => {
  const { type, does, away, sent, closed } = await open('stored');
  await type('Plans');
  await does('keydown', { key: 'Escape' });
  assert.deepEqual(closed, ['v1']);
  await away();
  assert.deepEqual(sent, []);
});

test('a refused name stays in the open field: it is not sent again by itself, but it is with Enter', async () => {
  const { input, type, does, server, sent, closed } = await open('refused');
  await type('Plans');
  await does('focusout');
  await does('focusout');
  assert.deepEqual([input().value, sent, closed], ['Plans', ['Plans'], []]);
  server.answer = 'stored';
  await does('keydown', { key: 'Enter' });
  assert.deepEqual([sent, closed], [['Plans', 'Plans'], ['v1']]);
});

test('a name typed when the tab is left is sent then; until it is stored the field stays open', async () => {
  const { type, does, server, sent, closed } = await open('on its way');
  await type('Plans');
  await turnTab('hidden');
  await turnTab('visible');
  assert.deepEqual([sent, closed], [['Plans'], []]);
  server.answer = 'stored';
  await does('focusout');
  assert.deepEqual([sent, closed], [['Plans', 'Plans'], ['v1']]);
});
