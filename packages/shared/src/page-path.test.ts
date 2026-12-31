import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPagePath, parsePagePath, sanitizePostLoginRedirect } from './page-path.ts';

test('buildPagePath builds /page/<encodedId>', () => {
  assert.equal(buildPagePath('abc-123'), '/page/abc-123');
  assert.equal(buildPagePath('a b/c'), '/page/a%20b%2Fc');
});

test('parsePagePath extracts decoded pageId from /page/<id> and rejects non-matching paths', () => {
  assert.equal(parsePagePath('/page/abc-123'), 'abc-123');
  assert.equal(parsePagePath('/pages/abc-123'), null, 'the REST API path is not a UI route');
  assert.equal(parsePagePath('/page/a%20b%2Fc'), 'a b/c');
  assert.equal(parsePagePath('/'), null);
  assert.equal(parsePagePath('/pages'), null);
  assert.equal(parsePagePath('/page/'), null);
  assert.equal(parsePagePath('/page/abc/extra'), null);
  assert.equal(parsePagePath('/p/token'), null);
  assert.equal(parsePagePath('/settings/notifications'), null);
  assert.equal(parsePagePath('/page/%E0%A4%A'), null, 'malformed percent encoding');
});

test('sanitizePostLoginRedirect allows only same-origin /page/ and /settings/ paths', () => {
  assert.equal(sanitizePostLoginRedirect('/page/abc-123'), '/page/abc-123');
  assert.equal(sanitizePostLoginRedirect('/page/abc-123?foo=1#bar'), '/page/abc-123?foo=1#bar');
  assert.equal(sanitizePostLoginRedirect('/settings/notifications'), '/settings/notifications');
  assert.equal(sanitizePostLoginRedirect('/settings/../page/abc'), '/page/abc');
  assert.equal(sanitizePostLoginRedirect('/page/../settings/notifications'), '/settings/notifications');

  assert.equal(sanitizePostLoginRedirect(null), null);
  assert.equal(sanitizePostLoginRedirect(undefined), null);
  assert.equal(sanitizePostLoginRedirect(''), null);
  assert.equal(sanitizePostLoginRedirect('/'), null);
  assert.equal(sanitizePostLoginRedirect('/p/token'), null);
  assert.equal(sanitizePostLoginRedirect('//evil.com/page/1'), null);
  assert.equal(sanitizePostLoginRedirect('https://evil.com/page/1'), null);
  assert.equal(sanitizePostLoginRedirect(' /page/1'), null);
  assert.equal(sanitizePostLoginRedirect('/page/\\evil'), null);
  assert.equal(sanitizePostLoginRedirect('/page/a\nb'), null);
  assert.equal(sanitizePostLoginRedirect('/page/../evil'), null);
  assert.equal(sanitizePostLoginRedirect('/settings/../evil'), null);
});
