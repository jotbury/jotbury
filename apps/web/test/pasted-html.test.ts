import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Plugin } from '@tiptap/pm/state';
import { MAX_TODO_INDENT } from '@jotbury/shared';
import { PastedBlocks, blocksInPastedHtml, htmlOf, treeOf, type DomNode } from '../src/pasted-html.ts';

// What pasted HTML becomes before the editor reads it. How the editor reads it, and what is stored, is tested in the
// browser (apps/e2e/tests/paste-html.spec.ts). Node has no DOM, so the HTML below, which is well formed, is read by this:

const VOID = /^(br|hr|img|input)$/i;
const unescape = (text: string) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, '\u00a0').replace(/&amp;/g, '&');

function parse(html: string): DomNode {
  const node = (nodeType: number, nodeName: string, nodeValue: string | null = null) => ({ nodeType, nodeName, nodeValue, childNodes: [] as DomNode[] });
  const body = node(1, 'BODY');
  const open = [body];
  for (const [token, comment, close, tag, attrs] of html.matchAll(/(<!--.*?-->)|<(\/)?([a-z]+[0-9]?)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>|[^<]+/gis)) {
    if (comment) open[0].childNodes.push(node(8, '#comment', comment));
    else if (!tag) open[0].childNodes.push(node(3, '#text', unescape(token)));
    else if (close) assert.equal(open.shift()!.nodeName, tag.toUpperCase(), `${token} in ${html}`);
    else {
      const attributes = Array.from(attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g), ([, name, value]) => ({ name, value: unescape(value ?? '') }));
      const element = { ...node(1, tag.toUpperCase()), attributes };
      open[0].childNodes.push(element);
      if (!VOID.test(tag)) open.unshift(element);
    }
  }
  assert.equal(open.length, 1, `unclosed element in ${html}`);
  return body;
}

const scope = globalThis as { DOMParser?: unknown };
beforeEach(() => {
  scope.DOMParser = class {
    parseFromString(html: string, type: string) {
      assert.equal(type, 'text/html');
      return { body: parse(html) };
    }
  };
});
afterEach(() => delete scope.DOMParser);

/** Pastes `html` and expects `expected`; without it, the very same HTML. */
function check(html: string, expected = html): void {
  assert.equal(blocksInPastedHtml(html), expected);
}
const todo = (text: string, checked = false, indent = 0) =>
  `<li data-type="taskItem" data-checked="${checked}"${indent ? ` data-indent="${indent}"` : ''}>${text}</li>`;
const todos = (...items: string[]) => `<ul data-type="taskList">${items.join('')}</ul>`;
const callout = (text: string, icon = '💡', more = '') => `<div data-type="callout"${icon ? ` data-callout-icon="${icon}"` : ''}${more}>${text}</div>`;
const toggle = (title: string, content: string, open = false) =>
  `<div data-type="toggle" data-open="${open}"><div class="toggle-summary">${title}</div><div class="toggle-content">${content}</div></div>`;

test('to-dos as Notion copies them: "[ ]" and "[x]" at the start of a list item', () => {
  check('<ul>\n<li>[ ] buy milk</li>\n<li>[x] <strong>pay</strong> rent</li>\n<li>[X]</li>\n</ul>', todos(todo('buy milk'), todo('<strong>pay</strong> rent', true), todo('', true)));
  check('<ul><li><p>[\u00a0] loose</p></li></ul>', todos(todo('loose')));
  check('<ul><li>[ ]no</li><li>[y] no</li><li>see [ ] there</li><li></li><li> </li></ul>');
  check('<ol><li>[ ] numbered</li></ol>');
  check('<p>[ ] not in a list</p>');
});

test('to-dos with a real checkbox, and as in the export of Notion', () => {
  check('<ul><li><input type="checkbox" checked> a</li><li><label><input type="checkbox"> b</label></li></ul>', todos(todo('a', true), todo('<label> b</label>')));
  check('<ul><li><input type="text"> a</li></ul>');
  check(
    '<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">a</span></li></ul>\n<ul class="to-do-list"><li><div class="checkbox checkbox-off"></div><span>b</span></li></ul><p>c</p>',
    `${todos(todo('<span class="to-do-children-checked">a</span>', true), todo('<span>b</span>'))}\n<p>c</p>`,
  );
});

test('to-dos inside to-dos are indented, other blocks inside a to-do follow it', () => {
  check(
    '<ul><li>[ ] a<ul><li>[x] b<ul><li>[ ] c</li></ul></li></ul></li><li>[ ] d</li></ul>',
    todos(todo('a'), todo('b', true, 1), todo('c', false, 2), todo('d')),
  );
  check(
    '<ul><li>[ ] a<p>more</p><div class="indented"><p>and more</p><ul><li>bullet</li></ul>tail</div></li><li>[ ] b</li></ul>',
    `${todos(todo('a<br>more<br>and more'))}<ul><li>bullet</li></ul>tail${todos(todo('b'))}`,
  );
  const deep = (n: number): string => `<ul><li>[ ] ${n}${n < 12 ? deep(n + 1) : ''}</li></ul>`;
  assert.ok(blocksInPastedHtml(deep(0)).endsWith(`${todo('12', false, MAX_TODO_INDENT)}</ul>`), 'never deeper than the editor allows');
});

test('bullets between to-dos stay bullets, in lists of their own', () => {
  check(
    '<ul class="x"><li>one</li><li>two</li><li>[ ] a</li>loose<li>three</li></ul>',
    `<ul class="x"><li>one</li><li>two</li></ul>${todos(todo('a'))}<ul class="x">loose<li>three</li></ul>`,
  );
  check('<ul><li>one<ul><li>[ ] a</li></ul></li></ul>', `<ul><li>one${todos(todo('a'))}</li></ul>`);
});

test('toggles: the title, open or closed, and what is inside', () => {
  check('<details open><summary>Title</summary><p>inside</p></details>', toggle('Title', '<p>inside</p>', true));
  check('<details><summary><h2>Big</h2> title<ul><li>x</li></ul></summary>text</details>', toggle('Big<br>title', '<ul><li>x</li></ul>text'));
  check('<details>no title</details>', toggle('', 'no title'));
  check(
    '<ul class="toggle"><li><details open=""><summary>Outer</summary><ul class="toggle"><li>\n<details><summary>Inner</summary></details></li></ul></details></li></ul>',
    toggle('Outer', toggle('Inner', ''), true),
  );
  check('<ul><li>a <details><summary>b</summary></details></li></ul>', `<ul><li>a ${toggle('b', '')}</li></ul>`);
});

test('callouts: from the clipboard, from the export, and as other pages write them', () => {
  check('<aside>\n💡 Mind the step\n\n</aside>', callout('Mind the step'));
  check('<aside>\n⚠ one\n<p>two</p><p> </p><ul><li>three</li></ul></aside>', `${callout('one<br>two', '⚠️')}<ul><li>three</li></ul>`);
  check('<aside><p>⚠️ with a variation selector</p></aside>', callout('with a variation selector', '⚠️'));
  check('<aside><img src="https://example.com/icon.png" width="40"> custom</aside>', callout('custom', ''));
  check('<aside><strong>no</strong> icon</aside>', callout('<strong>no</strong> icon', ''));
  check(
    '<figure class="block-color-red_background callout"><div style="font-size:1.5em"><span class="icon">🔥</span></div><div><p>hot</p></div></figure>',
    callout('hot', '🔥', ' data-block-bg="red"'),
  );
  check('<div class="callout"><span class="callout-icon">🌟</span><div>rare icon</div></div>', callout('🌟 rare icon', ''));
  check('<div class="callout"><img class="icon" src="https://example.com/icon.png"><div><section><p>a</p></section>b</div></div>', callout('a<br>b', ''));
  check('<div class="callout"><b></b></div>', callout('', ''));
});

test('the side column of a web page is not a callout', () => {
  check('<aside><h3>Related</h3><p>text</p></aside>');
  check('<aside><ul><li>menu</li></ul></aside>');
  check('<aside><img src="https://example.com/ad.png"></aside>');
  check('<div class="note">text</div><figure><p>text</p></figure>');
});

test('colours by name: text, background, whole blocks', () => {
  check('<p>a <mark class="highlight-red">b</mark></p>', '<p>a <mark class="highlight-red"><span data-wc-text="red">b</span></mark></p>');
  check('<p><mark class="highlight-teal_background">b</mark></p>', '<p><mark class="highlight-teal_background"><mark data-wc-bg="green">b</mark></mark></p>');
  check('<h2 class="block-color-blue">a</h2>', '<h2 class="block-color-blue" data-block-text="blue">a</h2>');
  check('<ul><li class="block-color-gray_background">a</li></ul>', '<ul><li class="block-color-gray_background" data-block-bg="gray">a</li></ul>');
  check('<p class="block-color-default highlight-ultraviolet_background xhighlight-red">a</p>');
  // A to-do has no colour of its own in the editor, so its text gets it; the same for a paragraph that becomes a line.
  check('<ul><li class="block-color-red">[ ] a</li></ul>', todos(todo('<span data-wc-text="red">a</span>')));
  check('<aside>a<p class="block-color-pink_background">b</p></aside>', callout('a<br><mark data-wc-bg="pink">b</mark>', ''));
});

test("colours by value: only Notion's own, however they are written", () => {
  const wrapped = (style: string, inner: string) => check(`<span style="${style}">a</span>`, `<span style="${style}">${inner}</span>`);
  wrapped('color:rgba(212, 76, 71, 1);font-weight:600', '<span data-wc-text="red">a</span>');
  wrapped('font-weight:600; COLOR: #D44C47', '<span data-wc-text="red">a</span>');
  wrapped('background: rgb(251 243 219)', '<mark data-wc-bg="yellow">a</mark>');
  wrapped('color:rgb(94,135,201);background-color:rgb(82,46,42)', '<span data-wc-text="blue"><mark data-wc-bg="red">a</mark></span>');
  for (const style of ['color:rgb(55,53,47)', 'color:#fff', 'color:red', 'background:url(https://example.com/x)', 'border-color:#d44c47', 'color:rgb(253,235,236)', 'color:#d44c4799', '']) {
    check(`<span style="${style}">a</span>`);
  }
  // Only where the wrapped content is still valid HTML.
  check('<table style="background:#fdebec"><tr style="background:#fdebec"><td>a</td></tr></table>');
});

test('everything else is left exactly as it was, and what the editor itself copied is not read at all', () => {
  check('<!-- x --><P Class="a">a &amp; b<br>c</P><script>[ ]</script><pre>  x\n</pre>');
  check('<ul>\n<li>a</li>\n</ul><ul></ul>');
  check('<ul data-pm-slice="0 0 []"><li>[ ] typed that way</li></ul>');
  check('');
});

test('what is written back is escaped, and what is not content is left out', () => {
  check(
    '<ul><li>[ ] a &lt;b&gt; &amp;&nbsp;c</li></ul><!-- x --><script>alert(1)</script><style>p{}</style><a href="/?a=1&amp;b=&quot;">l</a><hr>',
    `${todos(todo('a &lt;b&gt; &amp;&nbsp;c'))}<a href="/?a=1&amp;b=&quot;">l</a><hr>`,
  );
  assert.equal(htmlOf([treeOf({ nodeType: 1, nodeName: 'P', nodeValue: null, childNodes: [{ nodeType: 3, nodeName: '#text', nodeValue: null, childNodes: [] }] })]), '<p></p>');
});

test('the extension hands every paste to it', () => {
  const [plugin] = (PastedBlocks.config.addProseMirrorPlugins as unknown as () => Plugin[])();
  const transform = plugin.props.transformPastedHTML as (html: string) => string;
  assert.equal(transform('<ul><li>[x] a</li></ul>'), todos(todo('a', true)));
});
