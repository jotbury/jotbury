import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COLOR_NAMES,
  STORED_COLOR_NAMES,
  colorLabel,
  isStoredColorName,
  canonicalTextColor,
  canonicalHighlightColor,
  textColorClass,
  highlightColorClass,
  normalizeBlockColor,
  sanitizeLinkHref,
  isSafeLinkHref,
  normalizeLinkInput,
  TURN_INTO_ITEMS,
  TURN_INTO_IDS,
  turnIntoItem,
  blockMenuItems,
  isTurnIntoActive,
  currentBlockLabel,
} from './editor-format.ts';

test('palette is Notion ten names, default first and never stored', () => {
  assert.deepEqual(COLOR_NAMES, ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']);
  assert.equal(STORED_COLOR_NAMES.length, 9);
  assert.equal(isStoredColorName('default'), false);
  assert.equal(isStoredColorName('blue'), true);
  assert.equal(isStoredColorName('Blue'), false);
  assert.equal(isStoredColorName(5), false);
  assert.equal(colorLabel('default'), 'Default');
  assert.equal(colorLabel('purple'), 'Purple');
});

test('text and highlight colours accept names and legacy hex only, nothing arbitrary', () => {
  assert.equal(canonicalTextColor('blue'), 'blue');
  assert.equal(canonicalTextColor('  RED '), 'red');
  assert.equal(canonicalTextColor('#337ea9'), 'blue');
  assert.equal(canonicalTextColor('#fef3c7'), null); // highlight hex is not a text colour
  assert.equal(canonicalHighlightColor('#fef3c7'), 'yellow');
  assert.equal(canonicalHighlightColor('#337ea9'), null);
  assert.equal(canonicalHighlightColor('green'), 'green');
  for (const bad of ['default', 'red; background:url(x)', 'rgb(1,2,3)', '#ff0000', 'constructor', '__proto__', '', 7, null, undefined, {}]) {
    assert.equal(canonicalTextColor(bad), null, String(bad));
    assert.equal(canonicalHighlightColor(bad), null, String(bad));
  }
  assert.equal(textColorClass('#d44c47'), 'wc-text-red');
  assert.equal(textColorClass('nope'), null);
  assert.equal(highlightColorClass('pink'), 'wc-bg-pink');
  assert.equal(highlightColorClass('nope'), null);
});

test('block colour normalises names only', () => {
  assert.deepEqual(normalizeBlockColor('Red'), { background: 'red' });
  assert.equal(normalizeBlockColor('red; x'), null);
  assert.deepEqual(normalizeBlockColor({ text: 'blue', background: 'yellow', evil: 1 }), { text: 'blue', background: 'yellow' });
  assert.deepEqual(normalizeBlockColor({ text: 'blue' }), { text: 'blue' });
  assert.deepEqual(normalizeBlockColor({ background: 'green' }), { background: 'green' });
  assert.equal(normalizeBlockColor({ text: '#787774' }), null); // hex is not accepted for blocks
  assert.equal(normalizeBlockColor({ text: 'default' }), null);
  assert.equal(normalizeBlockColor(null), null);
  assert.equal(normalizeBlockColor(['red']), null);
  assert.equal(normalizeBlockColor(4), null);
});

test('sanitizeLinkHref allows http(s) and mailto and returns the href unchanged', () => {
  assert.equal(sanitizeLinkHref('https://example.com'), 'https://example.com');
  assert.equal(sanitizeLinkHref('HTTP://Example.com/a?b=1#c'), 'HTTP://Example.com/a?b=1#c');
  assert.equal(sanitizeLinkHref('mailto:a@b.co'), 'mailto:a@b.co');
  assert.equal(isSafeLinkHref('https://example.com'), true);
  const bad = [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd',
    'ftp://x.com', '//evil.com', '/relative', 'example.com', ' https://a.com', 'https://a.com ',
    'https://a.com/a b', 'https://a.com/\n', 'java\tscript:x', 'https://', 'mailto:', '',
    'https://' + 'a'.repeat(2050), 5, null, undefined, {},
  ];
  for (const b of bad) assert.equal(sanitizeLinkHref(b), null, String(b).slice(0, 30));
  assert.equal(isSafeLinkHref('javascript:alert(1)'), false);
  // unparseable but scheme-shaped
  assert.equal(sanitizeLinkHref('https://[bad'), null);
});

test('normalizeLinkInput adds https, rejects other schemes', () => {
  assert.deepEqual(normalizeLinkInput('example.com'), { ok: true, href: 'https://example.com/' });
  assert.deepEqual(normalizeLinkInput(' https://example.com/x '), { ok: true, href: 'https://example.com/x' });
  assert.deepEqual(normalizeLinkInput('mailto:a@b.co'), { ok: true, href: 'mailto:a@b.co' });
  assert.deepEqual(normalizeLinkInput('localhost:3000'), { ok: false, error: 'Only http, https, and mailto links are allowed.' });
  assert.deepEqual(normalizeLinkInput('http://localhost:3000'), { ok: true, href: 'http://localhost:3000/' });
  assert.deepEqual(normalizeLinkInput(''), { ok: false, error: 'Enter a URL.' });
  assert.deepEqual(normalizeLinkInput('   '), { ok: false, error: 'Enter a URL.' });
  assert.deepEqual(normalizeLinkInput('a\u0000b.com'), { ok: false, error: 'URL contains invalid characters.' });
  assert.deepEqual(normalizeLinkInput('//evil.com'), { ok: false, error: 'Enter a full URL starting with https:// or http://.' });
  assert.deepEqual(normalizeLinkInput('javascript:alert(1)'), { ok: false, error: 'Only http, https, and mailto links are allowed.' });
  assert.deepEqual(normalizeLinkInput('data:text/html,x'), { ok: false, error: 'Only http, https, and mailto links are allowed.' });
  assert.deepEqual(normalizeLinkInput('nodots'), { ok: false, error: 'Enter a valid domain (e.g. example.com).' });
  assert.deepEqual(normalizeLinkInput('http://'), { ok: false, error: 'Enter a valid URL.' });
  assert.deepEqual(normalizeLinkInput('https://exa mple.com'), { ok: false, error: 'Enter a valid URL.' });
  assert.deepEqual(normalizeLinkInput('mailto:'), { ok: false, error: 'Enter a valid email address.' });
  assert.deepEqual(normalizeLinkInput('http:///x'), { ok: true, href: 'http://x/' }); // WHATWG URL folds the slashes; result still passes the server check
  assert.deepEqual(normalizeLinkInput('https://a.com/' + 'a'.repeat(2050)), { ok: false, error: 'URL is too long (max 2048 characters).' });
});

test('turn-into list', () => {
  assert.equal(TURN_INTO_ITEMS.length, TURN_INTO_IDS.length);
  assert.deepEqual(TURN_INTO_ITEMS.map((i) => i.id), [...TURN_INTO_IDS]);
  assert.equal(turnIntoItem('h2')?.label, 'Heading 2');
  assert.equal(turnIntoItem('nope'), null);
  for (const level of [1, 2, 3]) assert.equal(turnIntoItem(`toggleH${level}`)?.toggle, true);
});

test('block menu items by block type', () => {
  const p = blockMenuItems('paragraph');
  assert.deepEqual(p.map((i) => i.action), ['turnInto', 'color', 'duplicate', 'delete']);
  assert.equal(p[0].submenu, true);
  assert.equal(p[3].danger, true);
  assert.deepEqual(blockMenuItems('heading').map((i) => i.label), ['Turn into', 'Make toggle heading', 'Color', 'Duplicate', 'Delete']);
  assert.equal(blockMenuItems('heading', { collapsibleHeading: true })[1].label, 'Make normal heading');
  assert.equal(blockMenuItems('heading', { headingLevel: 2 })[1].label, 'Make toggle heading');
  assert.equal(blockMenuItems('heading', { headingLevel: 4 })[1].action, 'color');
  assert.equal(blockMenuItems('heading', { headingLevel: 4, collapsibleHeading: true })[1].label, 'Make normal heading');
  assert.deepEqual(blockMenuItems('image').map((i) => i.action), ['duplicate', 'delete']);
  assert.deepEqual(blockMenuItems('codeBlock').map((i) => i.action), ['turnInto', 'duplicate', 'delete']);
});

function fakeEditor(active: Array<[string, number?]>) {
  return {
    isActive: (name: string, attrs?: Record<string, unknown>) =>
      active.some(([n, level]) => n === name && (attrs?.level === undefined || attrs.level === level)),
  };
}

test('isTurnIntoActive and currentBlockLabel read the block type at the cursor', () => {
  const h2 = fakeEditor([['heading', 2]]);
  assert.equal(isTurnIntoActive(h2, TURN_INTO_ITEMS.find((i) => i.id === 'h2')!), true);
  assert.equal(isTurnIntoActive(h2, TURN_INTO_ITEMS.find((i) => i.id === 'h1')!), false);
  assert.equal(currentBlockLabel(h2), 'Heading 2');
  assert.equal(currentBlockLabel(fakeEditor([['bulletList']])), 'Bulleted list');
  assert.equal(currentBlockLabel(fakeEditor([])), 'Text');
});
