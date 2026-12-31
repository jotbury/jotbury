import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isFetchableImageUrl, MAX_PASTE_REMOTE_IMAGES } from './remote-image-url.ts';

test('MAX_PASTE_REMOTE_IMAGES is 10', () => {
  assert.equal(MAX_PASTE_REMOTE_IMAGES, 10);
});

test('isFetchableImageUrl accepts valid https URLs up to 2048 chars', () => {
  assert.equal(isFetchableImageUrl('https://example.com/image.png'), true);
  assert.equal(isFetchableImageUrl('https://cdn.example.com:8443/a/b.webp?x=1&y=2#frag'), true);
  const prefix = 'https://example.com/';
  assert.equal(isFetchableImageUrl(prefix + 'a'.repeat(2048 - prefix.length)), true);
});

test('isFetchableImageUrl rejects non-strings, oversized strings, and unparseable URLs', () => {
  assert.equal(isFetchableImageUrl(null), false);
  assert.equal(isFetchableImageUrl(undefined), false);
  assert.equal(isFetchableImageUrl(123), false);
  assert.equal(isFetchableImageUrl({}), false);
  assert.equal(isFetchableImageUrl(''), false);
  assert.equal(isFetchableImageUrl('not-a-url'), false);
  const prefix = 'https://example.com/';
  assert.equal(isFetchableImageUrl(prefix + 'a'.repeat(2049 - prefix.length)), false);
});

test('isFetchableImageUrl rejects non-https, empty hostname, and credentials', () => {
  assert.equal(isFetchableImageUrl('file:///etc/passwd'), false);
  assert.equal(isFetchableImageUrl('http://example.com/image.png'), false);
  assert.equal(isFetchableImageUrl('data:image/png;base64,AAAA'), false);
  assert.equal(isFetchableImageUrl('javascript:alert(1)'), false);
  assert.equal(isFetchableImageUrl('https://user@example.com/image.png'), false);
  assert.equal(isFetchableImageUrl('https://:pass@example.com/image.png'), false);
  assert.equal(isFetchableImageUrl('https://user:pass@example.com/image.png'), false);
});
