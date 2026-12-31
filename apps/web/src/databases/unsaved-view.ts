// The filter and the sorts that a person has changed in a view without "Save for everyone". Only they see them, for as long
// as the page is open; what is stored of the view stays as it is.

import type { UnsavedView, ViewConfig } from '@jotbury/shared';
import { fromAst, toAst } from '@jotbury/shared/filter-tree';

type Asked = Pick<ViewConfig, 'filter' | 'sorts'>;

/** The same text for the same value: the server sends the parts of an object in another order than the filter editor. */
const textOf = (value: unknown): string =>
  JSON.stringify(value, (_key, part: unknown) =>
    part !== null && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );

/** Both as the filter editor writes them: it puts a group around a condition that stands alone. */
const sameFilter = (a: Asked['filter'], b: Asked['filter']): boolean => textOf(toAst(fromAst(a))) === textOf(toAst(fromAst(b)));
const sameSorts = (a: Asked['sorts'], b: Asked['sorts']): boolean => textOf(a ?? []) === textOf(b ?? []);

/** Whether two views, as far as their filter and sorts go, show the same rows in the same order. */
export const asksTheSame = (a: Asked, b: Asked): boolean => sameFilter(a.filter, b.filter) && sameSorts(a.sorts, b.sorts);

/** What of `changed` differs from what is saved; null when nothing does. */
export function stillUnsaved(saved: Asked, changed: UnsavedView | null | undefined): UnsavedView | null {
  const { filter, sorts } = changed ?? {};
  const unsaved: UnsavedView = {};
  if (filter !== undefined && !sameFilter(filter, saved.filter)) unsaved.filter = filter;
  if (sorts !== undefined && !sameSorts(sorts, saved.sorts)) unsaved.sorts = sorts;
  return Object.keys(unsaved).length > 0 ? unsaved : null;
}

/** All other settings of a view. They are saved at once, and by themselves, so that no filter or sort goes with them. */
export function settingsOf({ v: _v, filter: _filter, sorts: _sorts, ...settings }: ViewConfig): Omit<ViewConfig, 'v' | 'filter' | 'sorts'> {
  return settings;
}
