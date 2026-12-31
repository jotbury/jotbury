import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as shared from '@jotbury/shared';
import * as Y from 'yjs';
import { MAX_UPDATE_BYTES, MAX_YDOC_BYTES } from '../src/collab/rooms.ts';
import { validateYDoc } from '../src/collab/validate.ts';

test('the browser knows the limits of the live editing server', () => {
  assert.equal(shared.MAX_UPDATE_BYTES, MAX_UPDATE_BYTES);
  assert.equal(shared.MAX_YDOC_BYTES, MAX_YDOC_BYTES);
});

test('and the longest text it takes', () => {
  const page = (length: number) => {
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('x'.repeat(length))]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
    return validateYDoc(doc);
  };
  assert.equal(page(shared.MAX_PAGE_TEXT_LENGTH).valid, true);
  assert.equal(page(shared.MAX_PAGE_TEXT_LENGTH + 1).kind, 'limit');
});
