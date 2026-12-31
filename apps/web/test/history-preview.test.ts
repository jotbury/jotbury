import test from 'node:test';
import assert from 'node:assert/strict';
import { previewDoc } from '../src/history-preview.ts';

const heading = (open: boolean) => ({ type: 'heading', attrs: { level: 2, collapsible: true, open }, content: [{ type: 'text', text: 'Plan' }] });
const line = { type: 'paragraph', content: [{ type: 'text', text: 'below' }] };

test('a folded heading is shown open, also inside a column, and nothing else changes', () => {
  const columns = (open: boolean) => ({ type: 'columnList', content: [{ type: 'column', content: [heading(open), line] }] });
  const toggle = { type: 'toggle', attrs: { open: false }, content: [{ type: 'toggleSummary' }] };
  assert.deepEqual(previewDoc({ type: 'doc', content: [heading(false), line, columns(false), toggle] }, (doc) => doc), {
    type: 'doc',
    content: [heading(true), line, columns(true), toggle],
  });
});

test('only what is left after cleaning is shown', () => {
  const clean = (doc: object) => ({ ...doc, content: [line] });
  assert.deepEqual(previewDoc({ type: 'doc', content: [heading(false)] }, clean), { type: 'doc', content: [line] });
  assert.equal(previewDoc({ type: 'doc', content: [line] }, () => null), null);
});

test('a version without a document is an empty page: a stored text is never read as HTML', () => {
  for (const nothing of [null, undefined, '<b>text</b>', 7]) assert.equal(previewDoc(nothing, (doc) => doc), null);
});
