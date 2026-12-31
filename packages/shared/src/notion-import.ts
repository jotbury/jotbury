// "From Notion" in the Import window: what the server says about an import and the window shows.

export interface NotionImportItem {
  id: string;
  kind: 'page' | 'table';
  title: string;
  icon: string | null;
  /** Only when that page is in the list too. */
  parentId: string | null;
}
/** Something that is not as it was in Notion: `kind` is a warning of the importer. */
export interface NotionImportNote {
  kind: string;
  count: number;
}
/** Something that could not be copied. */
export interface NotionImportMissed {
  kind: string;
  title: string | null;
  code: string;
}
export interface NotionImportCounts {
  pages: number;
  tables: number;
  rows: number;
  files: number;
}
export interface NotionImportLink {
  pageId: string;
  title: string;
  icon: string | null;
  kind: 'page' | 'table';
}
export type NotionImportFailure =
  | 'bad_key'
  | 'nothing_shared'
  | 'nothing_read'
  | 'notion_unreachable'
  | 'too_big'
  | 'too_slow'
  | 'import_already_running'
  | 'stopped'
  | 'failed';

export interface NotionImportFindings {
  counts: NotionImportCounts;
  notes: NotionImportNote[];
  missed: NotionImportMissed[];
  /** How many more there are than `missed` lists. */
  missedMore: number;
}

export type NotionImportStep =
  | { step: 'none' }
  | { step: 'listing' }
  | { step: 'choose'; items: NotionImportItem[] }
  | { step: 'reading'; done: number }
  | ({ step: 'preview'; refused?: 'import_already_running' } & NotionImportFindings)
  | { step: 'importing'; done: number; total: number }
  | ({ step: 'done'; links: NotionImportLink[] } & NotionImportFindings)
  | { step: 'failed'; during: 'listing' | 'reading' | 'importing'; code: NotionImportFailure };

/** `job`: the id of the import, '' when there is none. Each change names it, so that an old tab changes nothing. */
export type NotionImportStatus = { job: string } & NotionImportStep;

export const NOTION_IMPORT_MAX_CHOSEN = 1000;
