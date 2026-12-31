import * as Y from 'yjs';
import { MIN_COLUMNS, canToggleHeading, normalizeCodeLanguage } from '@jotbury/shared';
import { INLINE_NODES, splitCallout, splitCallouts } from '../blocks/callout-lines.ts';
import { MAX_DOC_DEPTH, MAX_DOC_NODES } from '../blocks/service.ts';
import { convertChildren } from './seed.ts';
import { yXmlElementToJson } from './validate.ts';

// Same level rule as the sanitiser (blocks/service.ts clampInt(level, 1, 4, 1)).
function sanitisedHeadingLevel(level: unknown): number {
  if (typeof level !== 'number' || !Number.isFinite(level)) return 1;
  return Math.min(4, Math.max(1, Math.round(level)));
}

/** Node count so far; `over` is set once the document has more nodes than the validator allows, and the walk stops. */
interface Budget {
  nodes: number;
  over: boolean;
}

function spend(budget: Budget): boolean {
  if (++budget.nodes > MAX_DOC_NODES) budget.over = true;
  return budget.over;
}

/** What the walk found: whether it changed anything, and whether the editor leaves the element out of the page. */
interface Found {
  changed: boolean;
  leftOut: boolean;
}

function normaliseElement(el: Y.XmlElement, depth: number, budget: Budget): Found {
  // Deeper than the validator allows: it rejects the document anyway, so do not walk (or recurse) any further.
  if (depth > MAX_DOC_DEPTH) return { changed: false, leftOut: false };
  // Same budget as the validator (collab/validate.ts: the doc counts 1, then every element and text node).
  if (spend(budget)) return { changed: false, leftOut: false };
  let changed = false;
  if (el.nodeName === 'codeBlock') {
    const language = el.getAttribute('language') as unknown;
    if (typeof language === 'string') {
      const id = normalizeCodeLanguage(language);
      if (id === null) {
        el.removeAttribute('language');
        changed = true;
      } else if (id !== language) {
        el.setAttribute('language', id);
        changed = true;
      }
    }
  } else if (el.nodeName === 'heading') {
    if (el.getAttribute('collapsible') === (true as never) && !canToggleHeading(sanitisedHeadingLevel(el.getAttribute('level')))) {
      el.setAttribute('collapsible', false as never);
      changed = true;
    }
  }
  const inside = normaliseChildren(el, el.nodeName, depth + 1, budget);
  return { changed: changed || inside.changed, leftOut: inside.leftOut };
}

const spansRows = (cell: Y.XmlElement | Y.XmlText): boolean => cell instanceof Y.XmlElement && Number(cell.getAttribute('rowspan')) > 1;

/**
 * Whether a block has to be replaced as a whole once the editor leaves `leftOut` of its children out. Mostly because it is
 * then left out too: what it holds is required (its schema). The row of a table stays, but the editor gives it an empty
 * cell for each one it lost. Beside a new cell in that row this would be one too many, and every open browser would then
 * lengthen the other rows, again and again. So the whole row is new, and the whole table if a cell of that row reaches
 * into the next one, for then the editor has put empty cells into both.
 */
function replacedWith(type: string, leftOut: Y.XmlElement[], left: number): boolean {
  if (left === 0 || type === 'toggle' || type === 'tableRow') return true;
  if (type === 'table') return leftOut.some((row) => row.toArray().some((cell) => spansRows(cell as Y.XmlElement)));
  return type === 'columnList' && left < MIN_COLUMNS;
}

function normaliseChildren(parent: Y.XmlFragment, type: string, depth: number, budget: Budget): Found {
  const children = parent.toArray();
  const leftOut: Y.XmlElement[] = [];
  let changed = false;
  for (const child of children) {
    if (child instanceof Y.XmlElement) {
      const found = normaliseElement(child, depth, budget);
      if (found.changed) changed = true;
      if (found.leftOut) leftOut.push(child);
    } else {
      spend(budget);
    }
    if (budget.over) return { changed, leftOut: false };
  }
  // A callout holds text only: with a block inside the editor leaves it out, and what cannot be without it as well.
  if (type === 'callout' && children.some((child) => child instanceof Y.XmlElement && !INLINE_NODES.has(child.nodeName))) {
    return { changed, leftOut: true };
  }
  if (leftOut.length === 0) return { changed, leftOut: false };
  if (type !== 'doc' && replacedWith(type, leftOut, children.length - leftOut.length)) return { changed, leftOut: true };
  for (const child of leftOut) {
    const node = yXmlElementToJson(child, depth);
    // Something in it is refused whatever its shape: it stays, and the caller finds the document invalid.
    if (!node) continue;
    // Beside the element itself, not by its number: Yjs finds a number by walking from the first child, and there can be
    // thousands of them.
    parent.insertAfter(child, convertChildren(splitCallout(splitCallouts(node), type) as Parameters<typeof convertChildren>[0]));
    parent.doc!.transact((transaction) => child._item!.delete(transaction));
    changed = true;
  }
  return { changed, leftOut: false };
}

export type LegacyNormaliseResult = 'changed' | 'unchanged' | 'over_budget';

/**
 * Bring a stored Y document written before a sanitiser change up to what the sanitiser now produces, on the same Y.Doc,
 * as ordinary CRDT operations, so that a client that still holds the old state merges them:
 * - 2026-11-27 (12ea28a): a code-block language alias becomes its id, an unknown language is dropped, and an H4 cannot be
 *   collapsible. Only attributes change, so the client's offline edits land in items that still exist. Column layouts are
 *   left alone: 4 and 5 columns are valid stored forms.
 * - 2026-12-22: a callout with blocks inside is split (blocks/callout-lines.ts). The editor of such a client has taken it
 *   out of its copy, together with every block that cannot be without it (a toggle, a column layout), and sends that. So
 *   exactly what it has taken out is replaced as a whole, by new elements that its deletion cannot reach: the words stand
 *   there once, on both sides. The price is what somebody typed in such a client and the server never got, where the
 *   client still shows a part of what is replaced: the other cells of a table row that had such a callout alone in a cell
 *   (`replacedWith`), and the text of a callout whose only blocks were callouts of this kind. Rare: a client that may
 *   write sends what it has taken out as soon as it opens the page, and then there is nothing left to replace.
 * 'over_budget' means the walk stopped at the validator's node limit; the caller must not use the document (whatever is
 * already changed is discarded with it). It never makes a document valid on its own: the caller re-validates.
 */
export function normaliseLegacyYDoc(doc: Y.Doc): LegacyNormaliseResult {
  const budget: Budget = { nodes: 1, over: false };
  const { changed } = doc.transact(() => normaliseChildren(doc.getXmlFragment('default'), 'doc', 1, budget), 'server');
  if (budget.over) return 'over_budget';
  return changed ? 'changed' : 'unchanged';
}
