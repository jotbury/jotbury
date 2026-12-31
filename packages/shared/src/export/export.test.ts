import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docToMarkdown, docToHtml, escapeMarkdownText, isSafeExportUrl } from './index.ts';

const IMG_UUID = '11111111-2222-3333-4444-555555555555';
const PAGE_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const FULL_DOC = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title One' }] },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Heading Two' }] },
    { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Heading Three' }] },
    { type: 'heading', attrs: { level: 4 }, content: [{ type: 'text', text: 'Heading Four' }] },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Plain ' },
        { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'italic', marks: [{ type: 'italic' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'strike', marks: [{ type: 'strike' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'code()', marks: [{ type: 'code' }] },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'under', marks: [{ type: 'underline' }] },
        {
          type: 'text',
          text: 'link',
          marks: [{ type: 'link', attrs: { href: 'https://example.com/a(b)' } }],
        },
        {
          type: 'text',
          text: 'colored',
          marks: [
            { type: 'textStyle', attrs: { color: '#337ea9' } },
            { type: 'highlight', attrs: { color: '#fef3c7' } },
          ],
        },
      ],
    },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Item 1' }] },
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nested bullet' }] }],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      type: 'orderedList',
      attrs: { start: 3 },
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Third' }] }],
        },
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Fourth' }] }],
        },
      ],
    },
    {
      type: 'taskList',
      content: [
        { type: 'taskItem', attrs: { checked: true }, content: [{ type: 'text', text: 'Done' }] },
        { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'text', text: 'Todo' }] },
      ],
    },
    {
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Quoted text' }] }],
    },
    {
      type: 'callout',
      content: [{ type: 'text', text: 'Remember this' }],
    },
    {
      type: 'toggle',
      attrs: { open: false },
      content: [
        { type: 'toggleSummary', content: [{ type: 'text', text: 'Click me' }] },
        {
          type: 'toggleContent',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hidden body' }] }],
        },
      ],
    },
    {
      type: 'codeBlock',
      attrs: { language: 'ts' },
      content: [{ type: 'text', text: 'const x = 1;' }],
    },
    { type: 'horizontalRule' },
    {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col A' }] }] },
            { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col B' }] }] },
          ],
        },
        {
          type: 'tableRow',
          content: [
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a|1' }] }] },
            { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b2' }] }] },
          ],
        },
      ],
    },
    { type: 'image', attrs: { imageId: IMG_UUID, alt: 'Diagram' } },
    { type: 'pageLink', attrs: { pageId: PAGE_UUID } },
    {
      type: 'unknownWidget',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Fallback text' }] }],
    },
  ],
};

test('docToMarkdown renders every node and mark type', () => {
  const md = docToMarkdown(FULL_DOC, {
    pageTitles: { [PAGE_UUID]: 'Linked Page' },
    imageExts: { [IMG_UUID]: 'jpg' },
  });

  assert.match(md, /^# Title One/m);
  assert.match(md, /^## Heading Two/m);
  assert.match(md, /^### Heading Three/m);
  assert.match(md, /^#### Heading Four/m);
  assert.ok(md.includes('**bold**'));
  assert.ok(md.includes('*italic*'));
  assert.ok(md.includes('~~strike~~'));
  assert.ok(md.includes('`code()`'));
  assert.ok(md.includes('<u>under</u>'));
  assert.ok(md.includes('[link](https://example.com/a(b%29)'));
  assert.ok(md.includes('colored'));
  assert.ok(!md.includes('#337ea9'));
  assert.ok(!md.includes('#fef3c7'));
  assert.ok(md.includes('- Item 1\n  - Nested bullet'));
  assert.ok(md.includes('3. Third\n4. Fourth'));
  assert.ok(md.includes('- [x] Done\n- [ ] Todo'));
  assert.ok(md.includes('> Quoted text'));
  assert.ok(md.includes('> **💡** Remember this'));
  assert.ok(md.includes('<details>\n<summary>Click me</summary>\n\nHidden body\n\n</details>'));
  assert.ok(md.includes('```typescript\nconst x = 1;\n```'));
  assert.ok(md.includes('\n---\n'));
  assert.ok(md.includes('| Col A | Col B |\n| --- | --- |\n| a\\|1 | b2 |'));
  assert.ok(md.includes(`![Diagram](assets/${IMG_UUID}.jpg)`));
  assert.ok(md.includes('Linked Page'));
  assert.ok(!md.includes(`${PAGE_UUID}.md`));
  assert.ok(md.includes('Fallback text'));
});

test('docToMarkdown renders relative internal links when pagePaths and currentPath are provided', () => {
  const PAGE_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const PAGE_C = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const pageTitles = {
    [PAGE_UUID]: 'Linked Page',
    [PAGE_B]: 'Sibling Note',
    [PAGE_C]: 'Deep Child',
  };
  const pagePaths = {
    [PAGE_UUID]: 'Root Page.md',
    [PAGE_B]: 'Eng/Sibling Note.md',
    [PAGE_C]: 'Eng/Sub/Deep Child.md',
  };
  const doc = {
    type: 'doc',
    content: [
      { type: 'pageLink', attrs: { pageId: PAGE_UUID } },
      { type: 'pageLink', attrs: { pageId: PAGE_B } },
      { type: 'pageLink', attrs: { pageId: PAGE_C } },
    ],
  };

  const mdFromEng = docToMarkdown(doc, {
    pageTitles,
    pagePaths,
    currentPath: 'Eng/Current.md',
  });
  assert.ok(mdFromEng.includes('[Linked Page](../Root%20Page.md)'));
  assert.ok(mdFromEng.includes('[Sibling Note](Sibling%20Note.md)'));
  assert.ok(mdFromEng.includes('[Deep Child](Sub/Deep%20Child.md)'));
});

test('docToMarkdown renders missing image placeholder when imageId is in missingImageIds', () => {
  const md = docToMarkdown(
    {
      type: 'doc',
      content: [{ type: 'image', attrs: { imageId: IMG_UUID, alt: 'Lost' } }],
    },
    {
      imageExts: { [IMG_UUID]: 'png' },
      missingImageIds: new Set([IMG_UUID]),
    },
  );
  assert.equal(md.trim(), `![missing image](missing:${IMG_UUID})`);
});

test('docToMarkdown renders pageLink as plain text when title map is absent', () => {
  const md = docToMarkdown({
    type: 'doc',
    content: [{ type: 'pageLink', attrs: { pageId: PAGE_UUID } }],
  });
  assert.equal(md.trim(), PAGE_UUID);
});

test('docToMarkdown escapes Markdown control characters and neutralises hostile text', () => {
  const md = docToMarkdown({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '<script>alert(1)</script> *not bold* # heading [x](y)' },
          {
            type: 'text',
            text: ' click',
            marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
          },
          {
            type: 'text',
            text: ' data',
            marks: [{ type: 'link', attrs: { href: 'data:text/html,<script>1</script>' } }],
          },
        ],
      },
    ],
  });

  assert.ok(!md.includes('<script>'));
  assert.ok(md.includes('\\<script\\>'));
  assert.ok(md.includes('\\*not bold\\*'));
  assert.ok(!md.includes('javascript:'));
  assert.ok(!md.includes('data:text/html'));
  assert.ok(md.includes('click'));
  assert.ok(md.includes('data'));
});

test('docToMarkdown handles deeply nested and giant inputs without throwing', () => {
  let node: Record<string, unknown> = { type: 'paragraph', content: [{ type: 'text', text: 'deep' }] };
  for (let i = 0; i < 250; i++) {
    node = { type: 'blockquote', content: [node] };
  }
  const md = docToMarkdown({ type: 'doc', content: [node] });
  assert.equal(typeof md, 'string');
  assert.equal(escapeMarkdownText('a*b'), 'a\\*b');
});

test('docToHtml produces self-contained escaped HTML with safe links only', () => {
  const html = docToHtml(
    {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '<script>alert(1)</script>' },
            {
              type: 'text',
              text: 'bad',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
            },
            {
              type: 'text',
              text: 'good',
              marks: [{ type: 'link', attrs: { href: 'https://example.com' } }],
            },
          ],
        },
      ],
    },
    { title: 'My <Title>' },
  );

  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.ok(html.includes('<title>My &lt;Title&gt;</title>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes('<a href="https://example.com" rel="noopener noreferrer nofollow">good</a>'));
  assert.equal(isSafeExportUrl('mailto:a@b.com'), true);
  assert.equal(isSafeExportUrl('javascript:alert(1)'), false);
});

test('docToHtml embeds data URIs when imageDataUris is provided and omits missing images', () => {
  const OTHER_IMG = '22222222-2222-3333-4444-555555555555';
  const html = docToHtml(
    {
      type: 'doc',
      content: [
        { type: 'image', attrs: { imageId: IMG_UUID, alt: 'Embedded' } },
        { type: 'image', attrs: { imageId: OTHER_IMG, alt: 'TooBig' } },
      ],
    },
    {
      imageDataUris: {
        [IMG_UUID]: 'data:image/png;base64,iVBORw0KGgo=',
      },
    },
  );
  assert.ok(html.includes('<img src="data:image/png;base64,iVBORw0KGgo=" alt="Embedded">'));
  assert.ok(!html.includes('assets/'));
  assert.ok(html.includes('TooBig (image omitted)'));
});

const BLOCKS_DOC = {
  type: 'doc',
  content: [
    { type: 'tableOfContents' },
    { type: 'heading', attrs: { level: 1, collapsible: true, open: false }, content: [{ type: 'text', text: 'Intro <b>' }] },
    { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Deep' }] },
    {
      type: 'columnList',
      content: [
        { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'left' }] }] },
        { type: 'text', text: 'stray' },
        { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'right' }] }, { type: 'horizontalRule' }] },
        { type: 'column' },
      ],
    },
    { type: 'codeBlock', attrs: { language: 'py' }, content: [{ type: 'text', text: 'x' }] },
    { type: 'codeBlock', attrs: { language: '"><script>' }, content: [{ type: 'text', text: 'y' }] },
    { type: 'columnList' },
  ],
};

test('docToHtml renders columns, table of contents and fixed-list code languages', () => {
  const html = docToHtml(BLOCKS_DOC);
  assert.ok(html.includes('<nav class="toc" aria-label="Table of contents"><ul><li class="toc-l1">Intro &lt;b&gt;</li><li class="toc-l3">Deep</li></ul></nav>'));
  assert.ok(html.includes('<div class="columns"><div class="column"><p>left</p></div><div class="column"><p>right</p><hr></div><div class="column"></div></div>'));
  assert.ok(html.includes('<code class="language-python">x</code>'));
  assert.ok(html.includes('<pre><code>y</code></pre>'));
  assert.ok(html.includes('<div class="columns"></div>'));
  assert.ok(!html.includes('<script>'));
  assert.ok(!docToHtml({ type: 'doc', content: [{ type: 'tableOfContents' }] }).includes('<nav'));
});

test('docToMarkdown renders columns in order, table of contents and fixed-list code languages', () => {
  const md = docToMarkdown(BLOCKS_DOC);
  assert.ok(md.startsWith('- Intro \\<b\\>\n    - Deep\n\n# Intro'));
  assert.ok(md.includes('left\n\nright\n\n---'));
  assert.ok(md.includes('```python\nx\n```'));
  assert.ok(md.includes('```\ny\n```'));
  assert.equal(docToMarkdown({ type: 'doc', content: [{ type: 'tableOfContents' }] }), '');
});

test('only the first table of contents block lists the headings, so many blocks cannot multiply the output', () => {
  const headings = Array.from({ length: 300 }, (_, i) => ({
    type: 'heading',
    attrs: { level: 1 },
    content: [{ type: 'text', text: `Heading ${i}` }],
  }));
  const tocs = Array.from({ length: 2000 }, () => ({ type: 'tableOfContents' }));
  const doc = { type: 'doc', content: [{ type: 'paragraph' }, ...tocs, ...headings] };

  const html = docToHtml(doc);
  assert.equal(html.split('<nav class="toc"').length - 1, 1);
  assert.equal(html.split('<li class="toc-l1">Heading 0</li>').length - 1, 1);
  assert.ok(html.length < 100_000, `html length ${html.length}`);

  const md = docToMarkdown(doc);
  assert.equal(md.split('- Heading 0\n').length - 1, 1);
  assert.ok(md.length < 100_000, `md length ${md.length}`);
});

test('the table of contents in an export is capped at 500 entries of 200 characters', () => {
  const headings = Array.from({ length: 600 }, (_, i) => ({
    type: 'heading',
    attrs: { level: 2 },
    content: [{ type: 'text', text: `${i}-${'z'.repeat(400)}` }],
  }));
  const doc = { type: 'doc', content: [{ type: 'tableOfContents' }, ...headings] };
  const html = docToHtml(doc);
  const nav = html.slice(html.indexOf('<nav class="toc"'), html.indexOf('</nav>'));
  assert.equal(nav.split('<li ').length - 1, 500);
  assert.ok(!nav.includes('z'.repeat(201)));
  const md = docToMarkdown(doc);
  const lines = md.split('\n').filter((l) => l.startsWith('  - '));
  assert.equal(lines.length, 500);
  assert.ok(lines.every((l) => l.length <= 4 + 200 + 4), 'each entry is cut to 200 characters (plus markdown)');
});

import { ExportBudgetError, MAX_TABLE_CELLS, EXPORT_OUTPUT_BUDGET_BYTES, withExportBudget, chargeExportBudget } from './index.ts';

const cell = (t: string) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

test('a ragged table that padding would blow up is refused before any row is padded (markdown and html)', () => {
  const wide = { type: 'tableRow', content: Array.from({ length: 500 }, () => cell('a')) };
  const narrow = Array.from({ length: 500 }, () => ({ type: 'tableRow', content: [cell('b')] }));
  const doc = { type: 'doc', content: [{ type: 'table', content: [wide, ...narrow] }] };
  assert.ok(500 * 501 > MAX_TABLE_CELLS && 500 * 501 * 3 < EXPORT_OUTPUT_BUDGET_BYTES, 'only the cell bound, not the byte budget, can stop this one');
  assert.throws(() => docToMarkdown(doc), ExportBudgetError);

  const flat = { type: 'doc', content: [{ type: 'table', content: Array.from({ length: 41 }, () => ({ type: 'tableRow', content: Array.from({ length: 5000 }, () => cell('c')) })) }] };
  assert.throws(() => docToHtml(flat), ExportBudgetError);
  // a table within the bound still renders
  const ok = { type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [cell('x'), cell('y')] }, { type: 'tableRow', content: [cell('z')] }] }] };
  assert.ok(docToMarkdown(ok).includes('| z |  |'));
  assert.ok(docToHtml(ok).includes('<td><p>z</p></td>'));
});

test('rendering stops with ExportBudgetError once text passes the 20 MB budget, and a page under it renders', () => {
  const para = (n: number) => ({ type: 'paragraph', content: [{ type: 'text', text: 'w'.repeat(n) }] });
  const big = { type: 'doc', content: Array.from({ length: 22 }, () => para(1024 * 1024)) };
  assert.equal(EXPORT_OUTPUT_BUDGET_BYTES, 20 * 1024 * 1024);
  assert.throws(() => docToMarkdown(big), ExportBudgetError);
  assert.throws(() => docToHtml(big), ExportBudgetError);
  const fine = { type: 'doc', content: Array.from({ length: 10 }, () => para(1024 * 1024)) };
  assert.ok(docToMarkdown(fine).length > 10 * 1024 * 1024);
  // the budget resets between calls
  assert.ok(docToHtml(fine).length > 10 * 1024 * 1024);
});

test('withExportBudget restores the outer budget and chargeExportBudget throws past the limit', () => {
  withExportBudget(() => {
    chargeExportBudget(5);
    assert.throws(() => withExportBudget(() => chargeExportBudget(11), 10), ExportBudgetError);
    chargeExportBudget(4);
    assert.throws(() => chargeExportBudget(2), ExportBudgetError);
  }, 10);
  chargeExportBudget(1e12); // unlimited outside a render
});

test('table rows without content render as empty rows in html and markdown', () => {
  const doc = { type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow' }, { type: 'tableRow', content: [cell('x')] }] }] };
  assert.ok(docToHtml(doc).includes('<tr></tr><tr><td><p>x</p></td></tr>'));
  assert.ok(docToMarkdown(doc).includes('| x |'));
});

test('the export budget counts UTF-8 bytes, not characters', async () => {
  const { chargeExportText } = await import('./index.ts');
  // '€' is one character but three UTF-8 bytes.
  assert.equal(withExportBudget(() => chargeExportText('€€'), 6), '€€');
  assert.throws(() => withExportBudget(() => chargeExportText('€€'), 5), ExportBudgetError);
});

test('code blocks and unknown blocks count toward the byte budget (multibyte text under the character count)', () => {
  // 7,000,001 characters is under 20 MB as a character count, but 21,000,003 UTF-8 bytes.
  const text = '€'.repeat(7_000_001);
  const code = { type: 'doc', content: [{ type: 'codeBlock', attrs: {}, content: [{ type: 'text', text }] }] };
  const unknown = { type: 'doc', content: [{ type: 'mysteryBlock', content: [{ type: 'text', text }] }] };
  assert.throws(() => docToMarkdown(code), ExportBudgetError);
  assert.throws(() => docToHtml(code), ExportBudgetError);
  assert.throws(() => docToMarkdown(unknown), ExportBudgetError);
  assert.throws(() => docToHtml(unknown), ExportBudgetError);
});

test('one image repeated by many nodes is charged per node: html past 20 MB is refused, one image still renders (run-5)', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const dataUri = `data:image/png;base64,${'A'.repeat(1024 * 1024)}`;
  const img = { type: 'image', attrs: { imageId: id, alt: 'pic' } };
  const many = { type: 'doc', content: Array.from({ length: 21 }, () => img) };
  assert.throws(() => docToHtml(many, { imageDataUris: { [id]: dataUri } }), ExportBudgetError);
  const one = docToHtml({ type: 'doc', content: [img] }, { imageDataUris: { [id]: dataUri } });
  assert.ok(one.includes(`<img src="${dataUri}" alt="pic">`));
  // A long alt text repeated on the omitted-image and asset-path figures is charged too.
  const longAlt = { type: 'image', attrs: { imageId: id, alt: 'x'.repeat(1024 * 1024) } };
  const alts = { type: 'doc', content: Array.from({ length: 21 }, () => longAlt) };
  assert.throws(() => docToHtml(alts, { imageDataUris: {} }), ExportBudgetError);
  assert.throws(() => docToHtml(alts), ExportBudgetError);
  assert.throws(() => docToMarkdown(alts), ExportBudgetError);
});

test('page-link titles are charged per link node in html and markdown (run-5)', () => {
  const id = '11111111-2222-4333-8444-666666666666';
  const title = 'T'.repeat(1024 * 1024);
  const link = { type: 'pageLink', attrs: { pageId: id } };
  const many = { type: 'doc', content: Array.from({ length: 21 }, () => link) };
  assert.throws(() => docToHtml(many, { pageTitles: { [id]: title } }), ExportBudgetError);
  assert.throws(() => docToMarkdown(many, { pageTitles: { [id]: title } }), ExportBudgetError);
  assert.throws(
    () => docToMarkdown(many, { pageTitles: { [id]: title }, pagePaths: { [id]: 'a.md' }, currentPath: 'b.md' }),
    ExportBudgetError,
  );
  assert.ok(docToHtml({ type: 'doc', content: [link] }, { pageTitles: { [id]: 'Short' } }).includes('<span class="page-link">Short</span>'));
});

test('markdown missing-image placeholders and unmapped page-link ids are charged (run-5, review)', () => {
  const ids = Array.from({ length: 400_000 }, (_, i) => `11111111-2222-4333-8444-${i.toString(16).padStart(12, '0')}`);
  const missing = { type: 'doc', content: ids.map((id) => ({ type: 'image', attrs: { imageId: id } })) };
  assert.throws(() => docToMarkdown(missing, { missingImageIds: new Set(ids) }), ExportBudgetError);
  const links = { type: 'doc', content: [...ids, ...ids].map((id) => ({ type: 'pageLink', attrs: { pageId: id } })) };
  assert.throws(() => docToMarkdown(links), ExportBudgetError);
  // One of each still renders.
  assert.ok(docToMarkdown({ type: 'doc', content: missing.content.slice(0, 1) }, { missingImageIds: new Set(ids) }).includes(`missing:${ids[0]}`));
  assert.ok(docToMarkdown({ type: 'doc', content: links.content.slice(0, 1) }).includes(ids[0]));
});

test('a markdown page link whose mapped title is blank renders "Untitled"', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const doc = { type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: id } }] };
  const md = docToMarkdown(doc, { pageTitles: { [id]: '   ' } });
  assert.match(md, /Untitled/);
});

test('docToMarkdown and docToHtml render taskItem indent levels 0, 1, 4', () => {
  const doc = {
    type: 'doc',
    content: [
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: true, indent: 0 }, content: [{ type: 'text', text: 'Root' }] },
          { type: 'taskItem', attrs: { checked: false, indent: 1 }, content: [{ type: 'text', text: 'One' }] },
          { type: 'taskItem', attrs: { checked: true, indent: 4 }, content: [{ type: 'text', text: 'Four' }] },
        ],
      },
    ],
  };

  const md = docToMarkdown(doc);
  assert.equal(md, '- [x] Root\n  - [ ] One\n        - [x] Four\n');

  const html = docToHtml(doc);
  assert.ok(html.includes('<li class="task-item"><input type="checkbox" disabled checked><span>Root</span></li>'));
  assert.ok(html.includes('<li class="task-item" style="margin-left:24px"><input type="checkbox" disabled><span>One</span></li>'));
  assert.ok(html.includes('<li class="task-item" style="margin-left:96px"><input type="checkbox" disabled checked><span>Four</span></li>'));
});

test('a cell over several columns or rows is exported to HTML as one, and only a number from 1 to 20 gets into the page', () => {
  const span = (text: string, attrs: Record<string, unknown>, type = 'tableCell') => ({ ...cell(text), type, attrs });
  const html = (...rows: unknown[][]) =>
    /<tbody>(.*)<\/tbody>/.exec(docToHtml({ type: 'doc', content: [{ type: 'table', content: rows.map((content) => ({ type: 'tableRow', content })) }] }))![1].replaceAll(/<\/?p>/g, '');
  assert.equal(
    html(
      [span('high', { colspan: 1, rowspan: 2, colwidth: [120] }), span('wide', { colspan: 2, rowspan: 1 }, 'tableHeader')],
      [span('both', { colspan: 2, rowspan: 2 })],
      [span('last', { colspan: 1, rowspan: 1 })],
    ),
    '<tr><td rowspan="2">high</td><th colspan="2">wide</th></tr><tr><td colspan="2" rowspan="2">both</td></tr><tr><td>last</td></tr>',
  );
  for (const [value, written] of [[21, 20], [1e12, 20], [2.4, 2], [0, 1], [-5, 1], [NaN, 1], [Infinity, 1], ['2', 1], ['2" onclick="x', 1], [null, 1], [[3], 1], [{ a: 3 }, 1]] as const) {
    const attrs = written > 1 ? ` colspan="${written}" rowspan="${written}"` : '';
    assert.equal(html([span('a', { colspan: value, rowspan: value })]), `<tr><td${attrs}>a</td></tr>`, String(value));
  }
});
