import { Prisma, type Page } from '@prisma/client';

// `searchText` is the whole text of a page, kept for the search. The web app reads it nowhere, so no answer to it carries
// it: until 2026-12-23 the list of the sidebar held the text of the whole workspace. A /v1 key with blocks:read still
// gets it (routes/v1.ts), and asks for it.

/** A page as the web app gets it. */
export type PageView = Omit<Page, 'searchText'>;

const { searchText: _wholeText, ...columns } = Prisma.PageScalarFieldEnum;

/** To read a page from the database without its text. A new column comes along by itself. */
export const PAGE_VIEW = Object.fromEntries(Object.keys(columns).map((column) => [column, true])) as Record<keyof typeof columns, true>;

export function withoutText<P extends { searchText: string }>(page: P): Omit<P, 'searchText'> {
  const { searchText: _omitted, ...view } = page;
  return view;
}
