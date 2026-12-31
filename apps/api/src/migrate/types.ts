// Shared types for the Notion-to-Jotbury migrator (export bundle, idmap, report).

export type NotionColor =
  | 'default'
  | 'gray'
  | 'brown'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'red'
  | 'gray_background'
  | 'brown_background'
  | 'orange_background'
  | 'yellow_background'
  | 'green_background'
  | 'blue_background'
  | 'purple_background'
  | 'pink_background'
  | 'red_background';

export interface NotionAnnotations {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
  color?: NotionColor;
}

export interface NotionRichText {
  type: 'text' | 'mention' | 'equation';
  plain_text: string;
  href?: string | null;
  annotations?: NotionAnnotations;
  text?: { content: string; link?: { url: string } | null };
  mention?: {
    type: 'user' | 'page' | 'database' | 'date' | 'link_preview' | 'link_mention' | 'template_mention';
    user?: { id: string; name?: string; person?: { email?: string } };
    page?: { id: string };
    database?: { id: string };
    date?: { start: string; end?: string | null };
    link_preview?: { url: string };
    link_mention?: { href?: string; title?: string };
  };
  equation?: { expression: string };
}

export interface NotionFileRef {
  type: 'file' | 'external';
  name?: string;
  file?: { url: string; expiry_time?: string };
  external?: { url: string };
  caption?: NotionRichText[];
}

export interface NotionIcon {
  type: 'emoji' | 'external' | 'file' | 'icon';
  emoji?: string;
  /** One of Notion's own drawings. */
  icon?: { name?: string; color?: string };
  external?: { url: string };
  file?: { url: string };
}

export interface NotionParent {
  type: 'workspace' | 'page_id' | 'database_id' | 'block_id';
  workspace?: boolean;
  page_id?: string;
  database_id?: string;
  block_id?: string;
}

export interface NotionSelectOption {
  id?: string;
  name: string;
  color?: string;
}

export interface NotionStatusGroup {
  id?: string;
  name: string;
  color?: string;
  option_ids?: string[];
}

export interface NotionPropertySchema {
  id: string;
  name: string;
  type: string;
  description?: string | null;
  title?: Record<string, unknown>;
  rich_text?: Record<string, unknown>;
  number?: { format?: string };
  select?: { options?: NotionSelectOption[] };
  multi_select?: { options?: NotionSelectOption[] };
  status?: { options?: NotionSelectOption[]; groups?: NotionStatusGroup[] };
  date?: Record<string, unknown>;
  people?: Record<string, unknown>;
  files?: Record<string, unknown>;
  checkbox?: Record<string, unknown>;
  url?: Record<string, unknown>;
  email?: Record<string, unknown>;
  phone_number?: Record<string, unknown>;
  formula?: { expression?: string };
  relation?: {
    database_id: string;
    type?: 'single_property' | 'dual_property';
    single_property?: Record<string, unknown>;
    dual_property?: {
      synced_property_name?: string;
      synced_property_id?: string;
    };
  };
  rollup?: {
    relation_property_id?: string;
    relation_property_name?: string;
    rollup_property_id?: string;
    rollup_property_name?: string;
    function?: string;
  };
  created_time?: Record<string, unknown>;
  created_by?: Record<string, unknown>;
  last_edited_time?: Record<string, unknown>;
  last_edited_by?: Record<string, unknown>;
  unique_id?: { prefix?: string | null };
  button?: Record<string, unknown>;
}

export interface NotionDatabase {
  object: 'database';
  id: string;
  created_time: string;
  last_edited_time: string;
  title: NotionRichText[];
  description?: NotionRichText[];
  icon?: NotionIcon | null;
  cover?: NotionFileRef | null;
  parent: NotionParent;
  properties: Record<string, NotionPropertySchema>;
  is_inline?: boolean;
  archived?: boolean;
  in_trash?: boolean;
}

export interface NotionPagePropertyValue {
  id: string;
  type: string;
  has_more?: boolean;
  title?: NotionRichText[];
  rich_text?: NotionRichText[];
  number?: number | null;
  select?: NotionSelectOption | null;
  multi_select?: NotionSelectOption[];
  status?: NotionSelectOption | null;
  date?: { start: string; end?: string | null; time_zone?: string | null } | null;
  checkbox?: boolean;
  url?: string | null;
  email?: string | null;
  phone_number?: string | null;
  people?: Array<{ id: string; name?: string; person?: { email?: string } }>;
  files?: NotionFileRef[];
  relation?: Array<{ id: string }>;
  rollup?: {
    type?: string;
    number?: number | null;
    date?: { start: string; end?: string | null } | null;
    array?: unknown[];
  };
  formula?: {
    type?: 'string' | 'number' | 'boolean' | 'date';
    string?: string | null;
    number?: number | null;
    boolean?: boolean | null;
    date?: { start: string; end?: string | null } | null;
  };
  unique_id?: { number?: number | null; prefix?: string | null };
  created_time?: string;
  last_edited_time?: string;
  created_by?: { id: string; name?: string; person?: { email?: string } };
  last_edited_by?: { id: string; name?: string; person?: { email?: string } };
  [key: string]: unknown;
}

export interface NotionPage {
  object: 'page';
  id: string;
  created_time: string;
  last_edited_time: string;
  created_by?: { id: string; name?: string; person?: { email?: string } };
  last_edited_by?: { id: string; name?: string; person?: { email?: string } };
  icon?: NotionIcon | null;
  cover?: NotionFileRef | null;
  parent: NotionParent;
  archived?: boolean;
  in_trash?: boolean;
  properties: Record<string, NotionPagePropertyValue>;
}

export interface NotionBlock {
  object: 'block';
  id: string;
  parent?: NotionParent;
  type: string;
  has_children?: boolean;
  archived?: boolean;
  in_trash?: boolean;
  children?: NotionBlock[];
  [key: string]: unknown;
}

export interface DownloadedFileRecord {
  /** Relative filename inside <bundle>/files/ */
  localName: string;
  originalName: string;
  mime: string | null;
  sizeBytes: number;
}

export interface ExportedDatabaseBundle {
  database: NotionDatabase;
  rowIds: string[];
}

export interface ExportedPageBundle {
  page: NotionPage;
  blocks: NotionBlock[];
}

export interface ExportManifest {
  version: 1;
  exportedAt: string;
  databaseIds: string[];
  pageIds: string[];
  rowIds: string[];
  /** Last edited timestamps by Notion object id (for resumable exports). */
  lastEdited: Record<string, string>;
  /** Map from Notion file URL (base without query string, or block/prop key) -> DownloadedFileRecord */
  files: Record<string, DownloadedFileRecord>;
  /** What an earlier export into this folder held and Notion does not have any more, by Notion id. */
  gone?: string[];
  /** What Notion did not give, by Notion id (or `[file]`, `[invalid]`): recorded, so that the import can name it. */
  notGiven?: Array<{ id: string; code: string }>;
  /** Every file of the folder with its length and hash, by its path in it. Written last: without it the export has not ended. */
  contents?: Record<string, { bytes: number; sha256: string }>;
  /** Set while an export writes into the folder. */
  unfinished?: true;
}

export interface IdMapEntry {
  /** A hash of the synced blocks that a page or row shows. They stand elsewhere: a change in one changes no time here. */
  synced?: string;
  jotburyId: string;
  kind: 'page' | 'database' | 'row' | 'property';
  lastEditedTime?: string;
  /** For databases, the hosting page id in Jotbury. */
  hostingPageId?: string;
  /** For properties and rows, parent Notion database id. */
  databaseId?: string;
  /** Provenance: Notion object/property id and Jotbury createdAt ISO string. */
  notionId?: string;
  createdAt?: string;
  /**
   * Refresh baseline: Jotbury's own timestamp for this object as read back after the importer's last write
   * (pages/rows: latest of page, doc block and row value updated_at; databases: database updated_at), ISO.
   * A later Jotbury timestamp means someone edited it in Jotbury after the last copy.
   */
  jotburyStamp?: string;
  /**
   * Pages and rows: the same baseline by what a person can have changed: a hash of title, icon, look, document and cells
   * without where the page lies, and when a relation was last written. It decides when it is there; older entries go by time.
   */
  jotburyWords?: string;
  /**
   * Set while the importer is writing this object: the version of its document before that (0: it had none). Still there at
   * the next run when this one was stopped; what is found then is half a copy and no edit of somebody.
   */
  unfinished?: number;
  /**
   * Beside `unfinished`: hashes of what the importer may overwrite and what was there before it began. Title, icon and wide picture
   * of a page; name, icon, description and the name of each column (by its id) of a table. What is neither this nor what Notion
   * has was written by somebody after the run was stopped. Of a row also the links, by column: ids of Jotbury.
   */
  before?: { look: Record<string, string>; links?: Record<string, string[] | null> };
  /** Databases only: fingerprint of name, icon, description and property definitions after the importer's last write. */
  jotburySchemaHash?: string;
  /** When the importer recorded the baseline (ISO). */
  importedAt?: string;
  /** For select/multi_select/status properties, Notion option id -> Jotbury option id. */
  optionIds?: Record<string, string>;
}

export interface IdMapFile {
  version: 1;
  workspaceId?: string;
  importId?: string;
  /** A new one with every run that writes. The database has the same one (table import_idempotency_keys): so an id map and a database that do not belong together are found out. */
  mark?: string;
  /** The mark of the run before, or null, while the new one is being put into the database. */
  markBefore?: string | null;
  entries: Record<string, IdMapEntry>;
  /** Uploaded media cache: "<jotburyPageId>:image:<localName>" or "<jotburyPageId>:file:<localName>" -> stored id */
  uploadedFiles?: Record<string, string>;
  /** The calendars that were made for linked views: Notion id of the view -> view in Jotbury. Each is made once. */
  views?: Record<string, string>;
}

export interface DatabaseCountReport {
  notionId: string;
  jotburyId: string | null;
  notionRows: number;
  /** The rows that are in the table of Jotbury after the run (a dry run: would be), whoever made them. */
  jotburyRows: number;
  /** Rows that no import made. */
  madeInJotbury?: number;
  /** Rows of Notion that were not added because of them (ImportOptions.addHeldBackRows). */
  heldBack?: number;
  /** Rows of Notion that were copied once and thrown away in Jotbury. */
  deletedInJotbury?: number;
  /** Rows that were copied once and are not in Notion any more. They stay in Jotbury. */
  goneFromNotion?: number;
  /** Rows that the table has in Notion and that Notion did not give when it was exported. */
  notGiven?: number;
  /** The importing account does not see the table (RefreshReport.outOfSight): what is in it is not known. */
  outOfSight?: true;
  /** The table holds the rows of Notion, without those that were thrown away in Jotbury, and no others. */
  match: boolean;
  /** Notion unique_id columns imported as Jotbury autonumber: imported number range and the next number Jotbury will give. */
  autonumbers?: AutonumberReport[];
}

export interface AutonumberReport {
  notionPropId: string;
  rows: number;
  min: number | null;
  max: number | null;
  /** Null when the counter has reached MAX_AUTONUMBER: Jotbury will refuse new rows in this database (409). */
  next: number | null;
  exhausted: boolean;
}

export interface FailureRecord {
  id: string;
  kind: 'page' | 'database' | 'property' | 'row' | 'relation' | 'rollup' | 'formula' | 'blocks' | 'file';
  code: string;
  /** What went wrong and where in the program, without anything of the content (reason.ts). */
  reason?: string;
}

export interface MigrationReport {
  dryRun: boolean;
  /** How many tables the manifest lists. */
  databasesListed: number;
  databases: DatabaseCountReport[];
  pages: {
    notionCount: number;
    jotburyCount: number;
    created: number;
    updated: number;
    skipped: number;
  };
  rows: {
    notionCount: number;
    jotburyCount: number;
    created: number;
    updated: number;
    skipped: number;
  };
  files: {
    total: number;
    uploaded: number;
    failed: number;
  };
  warningsByKind: Record<string, number>;
  failures: FailureRecord[];
  /** Counts-only refresh outcome (see import.ts "Jotbury wins" rule). Jotbury page ids only, never titles. */
  refresh?: RefreshReport;
}

export interface RefreshCounts {
  /** Created or updated from Notion in this run. */
  copied: number;
  /** Nothing changed on either side. */
  unchanged: number;
  /** Edited in Jotbury after the last copy, Notion unchanged: cut over, not written. */
  jotbury_newer: number;
  /** Edited in Jotbury AND changed in Notion: Jotbury kept, Notion change not copied. */
  conflict: number;
  /** No usable baseline and Jotbury looks touched: skipped, not written. */
  unknown_baseline: number;
}

export interface RefreshReport {
  /** Standalone pages (not in a database). */
  pages: RefreshCounts;
  /** Per Notion database id: the database object itself plus its rows. */
  databases: Record<string, RefreshCounts>;
  /** Jotbury ids of conflicts (Jotbury kept). */
  conflictJotburyIds: string[];
  /** Jotbury ids skipped for lack of a baseline. */
  unknownBaselineJotburyIds: string[];
  /** Tables with rows made in Jotbury: what is new in Notion may be one of them, so it was not added. Notion ids. */
  heldBackRows: Array<{ databaseId: string; madeInJotbury: number; notionIds: string[] }>;
  /** Columns that are of another type in Jotbury, which cannot take what Notion has: not written. Notion's database, Jotbury's column. */
  columnsLeft: Array<{ databaseId: string; jotburyId: string; inNotion: string; inJotbury: string }>;
  /**
   * Cells that are not in Jotbury as they are in Notion, though their rows are there. `cell_not_taken`: the column takes a part of
   * the value or nothing of it (then the cell is empty, or stays as it was). `option_not_in_table`: the row carries an option
   * that its table does not have in the export; it was made in Jotbury. `file_on_page`: pictures, links to files elsewhere and what
   * is too much for the cell are on the page of the row. `column_not_in_table`: the row has a column that its table does not
   * list, made in Notion while the export ran. Database, column and rows by their ids in Notion.
   */
  cells: Array<{ what: 'cell_not_taken' | 'option_not_in_table' | 'file_on_page' | 'column_not_in_table'; databaseId: string; columnId: string; jotburyId: string; notionIds: string[] }>;
  /**
   * What was moved in Jotbury to where the importing account does not see it: nothing of it was read or written. Without a Jotbury id:
   * new in Notion and not made, because it belongs under one of these.
   */
  outOfSight: Array<{ kind: 'page' | 'database'; notionId: string; jotburyId: string | null; newRows?: number; changedRows?: number }>;
  /** Tables on pages that are not in the export, by their ids in Notion: not shared, or a linked view (LinkedView). */
  missingTables: string[];
  /** Pages of Jotbury (ids) with a guest, whose new text has a mention or a link to a page. They keep the text they have. */
  withGuest: string[];
  /** What Notion did not give when it was exported (ExportManifest.notGiven). */
  notGiven: Array<{ id: string; code: string }>;
  /** What an earlier import copied and is not in Notion any more, or not shared any more. It stays in Jotbury. */
  gone: Array<{ kind: 'page' | 'database' | 'row'; jotburyIds: string[] }>;
}
