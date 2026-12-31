import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeImageLayout, IMAGE_LAYOUTS } from './image-layout.ts';

test('defaults when nothing valid is given', () => {
  assert.deepEqual(normalizeImageLayout(undefined), { width: 100, layout: 'center' });
  assert.deepEqual(normalizeImageLayout(null), { width: 100, layout: 'center' });
  assert.deepEqual(normalizeImageLayout('x'), { width: 100, layout: 'center' });
  assert.deepEqual(normalizeImageLayout({}), { width: 100, layout: 'center' });
});

test('every allowed layout passes through', () => {
  for (const layout of IMAGE_LAYOUTS) assert.equal(normalizeImageLayout({ layout }).layout, layout);
});

test('unknown or hostile layout values fall back to the default', () => {
  for (const layout of ['float:left', '', 'WRAP-LEFT', 'left; position:fixed', 7, null, {}, ['left']]) {
    assert.equal(normalizeImageLayout({ layout }).layout, 'center');
  }
});

test('width is rounded and clamped to 10-100', () => {
  assert.equal(normalizeImageLayout({ width: 55.6 }).width, 56);
  assert.equal(normalizeImageLayout({ width: 0 }).width, 10);
  assert.equal(normalizeImageLayout({ width: -50 }).width, 10);
  assert.equal(normalizeImageLayout({ width: 100000 }).width, 100);
  assert.equal(normalizeImageLayout({ width: 10 }).width, 10);
  assert.equal(normalizeImageLayout({ width: 100 }).width, 100);
});

test('non-numeric or non-finite width falls back to 100', () => {
  for (const width of ['50', '50%', NaN, Infinity, -Infinity, null, {}, [50], '50px; x']) {
    assert.equal(normalizeImageLayout({ width }).width, 100);
  }
});

test('only width and layout are ever returned', () => {
  assert.deepEqual(Object.keys(normalizeImageLayout({ width: 50, layout: 'left', style: 'x', src: 'http://e' })).sort(), ['layout', 'width']);
});
