import type { DocNode } from '../../src/blocks/doc-edit.ts';

// Callouts with blocks inside, in the places where the editor shows a callout, and what they are stored as
// (blocks/callout-lines.ts). Not here: at the beginning of a bullet, a numbered item or a to-do. The rule is the same there,
// but the editor leaves out the whole item, whatever the callout holds, because an item has to begin with a line of text.

export type Part = DocNode | string;
export const ID = '3f0e8a52-6a43-4a5e-9c1d-0b6f4f1a2b3c';
export const nodes = (parts: Part[]): DocNode[] => parts.map((part) => (typeof part === 'string' ? { type: 'text', text: part } : part));
export const n = (type: string, ...parts: Part[]): DocNode => ({ type, ...(parts.length > 0 ? { content: nodes(parts) } : {}) });
export const p = (...parts: Part[]) => n('paragraph', ...parts);
export const br = n('hardBreak');
export const ul = (...items: string[]) => n('bulletList', ...items.map((item) => n('listItem', p(item))));
export const callout = (...parts: Part[]): DocNode => ({ type: 'callout', attrs: { icon: '🔥', color: 'blue' }, ...(parts.length > 0 ? { content: nodes(parts) } : {}) });
export const doc = (...parts: Part[]): DocNode => ({ type: 'doc', content: nodes(parts) });
export const toggle = (...body: DocNode[]): DocNode => ({ type: 'toggle', attrs: { open: true }, content: [n('toggleSummary', 'title'), n('toggleContent', ...body)] });
export const cell = (...parts: Part[]): DocNode => ({ type: 'tableCell', attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: nodes(parts) });
export const cells = (...inside: DocNode[]): DocNode => ({ type: 'table', attrs: {}, content: [{ type: 'tableRow', attrs: {}, content: inside }] });

export const words = (node: DocNode): string => (node.text ?? '') + (node.content ?? []).map((child) => ` ${words(child)}`).join('');
export const inOrder = (page: DocNode) => words(page).split(/\s+/).filter(Boolean).join(' ');

export const bold = { type: 'text', text: 'bold', marks: [{ type: 'bold' }] };
export const link = { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: 'https://example.com/', target: '_blank', rel: 'noopener noreferrer nofollow' } }] };
export const coloured = { type: 'text', text: 'red', marks: [{ type: 'textStyle', attrs: { color: 'red' } }] };
export const mention: DocNode = { type: 'mention', attrs: { kind: 'user', id: ID, label: 'Ann' } };
export const formula: DocNode = { type: 'mathInline', attrs: { latex: 'x^2' } };

/** What comes in, and what is stored of it. */
export const RULES: Record<string, [DocNode[], DocNode[]]> = {
  'a paragraph': [[callout(p('one'))], [callout('one')]],
  'two paragraphs': [[callout(p('one'), p('two'))], [callout('one', br, 'two')]],
  'a paragraph, a list, a paragraph': [[callout(p('one'), ul('two'), p('three'))], [callout('one'), ul('two'), p('three')]],
  'a list first': [[callout(ul('one'), p('two'))], [callout(), ul('one'), p('two')]],
  'a heading': [[callout({ type: 'heading', attrs: { level: 2 }, content: nodes(['one']) })], [callout(), { type: 'heading', attrs: { level: 2 }, content: nodes(['one']) }]],
  'empty paragraphs at both ends': [[callout(p(), p('one'), p(), p())], [callout('one')]],
  'an empty paragraph before a list': [[callout(p('one'), p(), ul('two'))], [callout('one'), ul('two')]],
  'an empty paragraph between two others': [[callout(p('one'), p(), p('two'))], [callout('one', br, br, 'two')]],
  'nothing but an empty paragraph': [[callout(p())], [callout()]],
  'all that a line can hold': [
    [callout(p('a ', bold, ' ', link, br, coloured), p(mention, ' and ', formula))],
    [callout('a ', bold, ' ', link, br, coloured, br, mention, ' and ', formula)],
  ],
  'text beside paragraphs': [[callout('one ', bold, p('two'), 'three')], [callout('one ', bold, br, 'two', br, 'three')]],
  'text beside a list': [[callout(ul('one'), 'two ', bold, ul('three'), 'four')], [callout(), ul('one'), p('two ', bold), ul('three'), p('four')]],
  'a paragraph in a paragraph': [[callout(p(p('one'), p('two')), p('three'))], [callout('one', br, 'two', br, 'three')]],
  'a list in a paragraph': [[callout(p('one ', ul('two'), 'three'))], [callout('one '), ul('two'), p('three')]],
  'in a toggle': [[toggle(callout(p('one'), ul('two')), p('three'))], [toggle(callout('one'), ul('two'), p('three'))]],
  'in a quote, a bullet and a cell': [
    [n('blockquote', callout(p('one'))), n('bulletList', n('listItem', p('two'), callout(p('three')))), cells(cell(callout(p('four'), ul('five'))))],
    [n('blockquote', callout('one')), n('bulletList', n('listItem', p('two'), callout('three'))), cells(cell(callout('four'), ul('five')))],
  ],
  'in a callout': [[callout(p('one'), callout(p('two'), ul('three')), p('four'))], [callout('one'), callout('two'), ul('three'), p('four')]],
  'in a column': [
    [n('columnList', n('column', callout(p('one'), ul('two'))), n('column', callout(p('three'))))],
    [n('columnList', n('column', callout('one'), ul('two')), n('column', callout('three')))],
  ],
  'with columns inside': [
    [callout(p('one'), n('columnList', n('column', p('two')), n('column', p('three'))))],
    [callout('one'), n('columnList', n('column', p('two')), n('column', p('three')))],
  ],
  'with columns inside, below text in a column': [
    [n('columnList', n('column', p('one'), callout(p('two'), n('columnList', n('column', p('three')), n('column', p('four'))))), n('column', p('five')))],
    [n('columnList', n('column', p('one'), callout('two'), p('three'), p('four')), n('column', p('five')))],
  ],
  'with columns inside, in a column': [
    [n('columnList', n('column', callout(p('one'), n('columnList', n('column', p('two'), ul('three')), n('column', p('four'))), p('five'))), n('column', p('six')))],
    [n('columnList', n('column', callout('one'), p('two'), ul('three'), p('four'), p('five')), n('column', p('six')))],
  ],
};
