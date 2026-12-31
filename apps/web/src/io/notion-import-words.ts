import type {
  NotionImportFailure,
  NotionImportItem,
  NotionImportMissed,
} from '@jotbury/shared';

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** Warning kinds that only matter on refresh imports, not to a first-time importer. */
export const OTHER_NOTE_KINDS: ReadonlySet<string> = new Set([
  'column_deleted_in_jotbury',
  'column_name_kept',
  'column_type_differs',
  'database_deleted_in_jotbury',
  'database_out_of_sight',
  'gone_from_notion',
  'page_deleted_in_jotbury',
  'page_out_of_sight',
  'page_with_guest',
  'row_deleted_in_jotbury',
  'row_held_back',
  'row_made_in_jotbury_meanwhile',
  'unique_id_legacy_number',
]);

const NOTE_MESSAGES: Readonly<Record<string, (n: number) => string>> = {
  button_dropped: (n) =>
    `${n} ${plural(n, 'button column was', 'button columns were')} skipped because buttons are not supported here`,
  cell_link_dropped: (n) =>
    `${n} ${plural(n, 'link in a text cell was', 'links in text cells were')} left out because the text was too long`,
  cell_not_taken: (n) =>
    `${n} ${plural(n, 'table cell was', 'table cells were')} shortened or could not be copied in full`,
  child_database_missing: (n) =>
    `${n} ${plural(n, 'table shown on a page was', 'tables shown on pages were')} kept as plain text because the table was not included`,
  child_page_missing: (n) =>
    `${n} ${plural(n, 'link to a subpage was', 'links to subpages were')} kept as plain text because the page was not included`,
  column_not_in_table: (n) =>
    `${n} ${plural(n, 'value from an extra column was', 'values from extra columns were')} not copied`,
  'content-dropped': (n) =>
    `${n} ${plural(n, 'page had', 'pages had')} some content removed for safety while saving`,
  cover_dropped: (n) =>
    `${n} ${plural(n, 'cover image link could', 'cover image links could')} not be copied`,
  cover_file_dropped: (n) =>
    `${n} ${plural(n, 'uploaded cover image could', 'uploaded cover images could')} not be copied`,
  date_time_stripped: (n) =>
    `${n} ${plural(n, 'date had its', 'dates had their')} time of day removed`,
  embed_to_bookmark: (n) =>
    `${n} ${plural(n, 'embedded item was', 'embedded items were')} kept as a bookmark link`,
  file_fallback: (n) =>
    `${n} ${plural(n, 'external file was', 'external files were')} kept as a bookmark link`,
  file_missing: (n) =>
    `${n} ${plural(n, 'attached file could', 'attached files could')} not be downloaded`,
  file_on_page: (n) =>
    `${n} ${plural(n, 'file from a table cell was', 'files from table cells were')} placed on the row page instead`,
  file_wrapped_in_zip: (n) =>
    `${n} ${plural(n, 'file was', 'files were')} stored inside a zip archive`,
  formula_fallback: (n) =>
    `${n} ${plural(n, 'formula column was', 'formula columns were')} copied as plain text`,
  icon_dropped: (n) =>
    `${n} ${plural(n, 'custom icon could', 'custom icons could')} not be copied`,
  image_fallback: (n) =>
    `${n} ${plural(n, 'external image was', 'external images were')} kept as a link`,
  invalid_bookmark_url: (n) =>
    `${n} ${plural(n, 'bookmark had an', 'bookmarks had')} invalid ${plural(n, 'address', 'addresses')} and could not be copied`,
  invalid_date_dropped: (n) =>
    `${n} ${plural(n, 'date was', 'dates were')} skipped because ${plural(n, 'it was', 'they were')} not valid`,
  link_dropped: (n) =>
    `${n} ${plural(n, 'link address was', 'link addresses were')} removed while keeping the text`,
  not_given_by_notion: (n) =>
    `${n} ${plural(n, 'item was', 'items were')} not returned by Notion during the export`,
  option_not_in_table: (n) =>
    `${n} ${plural(n, 'select option was', 'select options were')} missing from the table schema and added automatically`,
  people_fallback_text: (n) =>
    `${n} ${plural(n, 'people column was', 'people columns were')} copied as names because some people have no account here`,
  person_unknown: (n) =>
    `${n} ${plural(n, 'mention of a person is', 'mentions of people are')} shown as unknown because Notion gave no name`,
  person_without_account: (n) =>
    `${n} ${plural(n, 'mention of a person who has no account here is', 'mentions of people who have no account here are')} kept as ${plural(n, 'a name', 'names')}`,
  relation_row_missing: (n) =>
    `${n} ${plural(n, 'link to a table row was', 'links to table rows were')} skipped because the row was not included`,
  relation_target_invalid: (n) =>
    `${n} ${plural(n, 'link to a table row was', 'links to table rows were')} skipped because the target could not be matched`,
  relation_target_missing: (n) =>
    `${n} ${plural(n, 'relation column was', 'relation columns were')} skipped because the linked table was not included`,
  rollup_unsupported: (n) =>
    `${n} ${plural(n, 'rollup column could', 'rollup columns could')} not be copied`,
  row_file_missing: (n) =>
    `${n} ${plural(n, 'file in a table cell could', 'files in table cells could')} not be downloaded`,
  row_file_upload_failed: (n) =>
    `${n} ${plural(n, 'file in a table cell could', 'files in table cells could')} not be uploaded`,
  title_cut: (n) =>
    `${n} ${plural(n, 'page title was', 'page titles were')} shortened to fit`,
  unmatched_user_mention: (n) =>
    `${n} ${plural(n, 'mention of a person was', 'mentions of people were')} kept as plain text because they have no account here`,
  unresolved_database_mention: (n) =>
    `${n} ${plural(n, 'mention of a table was', 'mentions of tables were')} kept as plain text because the table was not included`,
  unresolved_link_to_page: (n) =>
    `${n} ${plural(n, 'link to another page was', 'links to other pages were')} kept as a note because the page was not included`,
  unresolved_page_mention: (n) =>
    `${n} ${plural(n, 'mention of a page was', 'mentions of pages were')} kept as plain text because the page was not included`,
  unsupported_block: (n) =>
    `${n} ${plural(n, 'unsupported block was', 'unsupported blocks were')} replaced with a note`,
  unsupported_embed: (n) =>
    `${n} ${plural(n, 'embedded item could', 'embedded items could')} not be copied`,
  unsupported_property: (n) =>
    `${n} ${plural(n, 'unsupported table column was', 'unsupported table columns were')} skipped`,
};

export function noteText(kind: string, count: number): string {
  const formatter = OTHER_NOTE_KINDS.has(kind) ? undefined : NOTE_MESSAGES[kind];
  if (formatter) return formatter(count);
  return `${count} other small ${plural(count, 'difference', 'differences')}`;
}

export const KNOWN_NOTE_KINDS: ReadonlySet<string> = new Set(Object.keys(NOTE_MESSAGES));

const DURING_LABEL: Readonly<Record<'listing' | 'reading' | 'importing', string>> = {
  listing: 'looking up pages in Notion',
  reading: 'reading from Notion',
  importing: 'copying into this workspace',
};

export function failureText(
  code: NotionImportFailure,
  during: 'listing' | 'reading' | 'importing',
): string {
  switch (code) {
    case 'bad_key':
      return 'That Notion key was not accepted. Check that it was copied correctly and try again.';
    case 'nothing_shared':
      return 'No pages or tables are shared with this integration yet. Share at least one in Notion and try again.';
    case 'nothing_read':
      return 'None of the selected pages or tables could be read from Notion.';
    case 'notion_unreachable':
      return 'Notion could not be reached just now. Please try again in a moment.';
    case 'too_big':
      return 'This selection is too large to import at once. Select fewer pages or tables and try again.';
    case 'too_slow':
      return `The import took too long while ${DURING_LABEL[during]} and was stopped.`;
    case 'import_already_running':
      return 'Another import into this workspace is running. Try again when it is done.';
    case 'stopped':
      return during === 'importing'
        ? 'The import was stopped. What was copied before it stopped stays.'
        : 'The import was cancelled.';
    case 'failed':
      return `Something went wrong while ${DURING_LABEL[during]}. Please try again.`;
  }
}

const MISSED_KIND_LABEL: Readonly<Record<string, string>> = {
  page: 'Page',
  table: 'Table',
  database: 'Table',
  row: 'Row',
  file: 'File',
  blocks: 'Page text',
  property: 'Column',
  relation: 'Relation column',
  rollup: 'Rollup column',
  formula: 'Formula column',
};

const MISSED_CODE_REASON: Readonly<Record<string, string>> = {
  bad_key: 'Notion did not accept the key',
  notion_unreachable: 'Notion could not be reached',
  too_big: 'it is too large',
  'content-dropped': 'some content could not be kept safely',
  UnsupportedMediaTypeError: 'this file type is not supported',
};

export function missedText(missed: NotionImportMissed): string {
  const kind = MISSED_KIND_LABEL[missed.kind] ?? 'Item';
  const name = missed.title ? `${kind} "${missed.title}"` : kind;
  const reason = MISSED_CODE_REASON[missed.code];
  return reason ? `${name}: ${reason}.` : `${name} could not be copied.`;
}

export function refusalText(code: string): string {
  switch (code) {
    case 'wrong_step':
      return 'This import changed in another window. This is where it is now.';
    case 'import_running':
      return 'Another import of yours is still running. Wait for it to finish or stop it first.';
    case 'busy':
      return 'The server is busy with other imports right now. Try again in a moment.';
    default:
      return 'That could not be done right now. Please try again.';
  }
}

export interface NotionImportTreeNode extends NotionImportItem {
  children: NotionImportTreeNode[];
}

export function buildTree(items: NotionImportItem[]): NotionImportTreeNode[] {
  const nodes = new Map<string, NotionImportTreeNode>();
  for (const item of items) {
    nodes.set(item.id, { ...item, children: [] });
  }
  const roots: NotionImportTreeNode[] = [];
  for (const item of items) {
    const node = nodes.get(item.id)!;
    const parent = item.parentId && item.parentId !== item.id ? nodes.get(item.parentId) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

export function chosenIds(ticked: ReadonlySet<string>, items: NotionImportItem[]): string[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const result: string[] = [];
  for (const item of items) {
    if (!ticked.has(item.id)) continue;
    let ancestorTicked = false;
    let cur = item.parentId;
    const seen = new Set<string>([item.id]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (ticked.has(cur)) {
        ancestorTicked = true;
        break;
      }
      cur = byId.get(cur)?.parentId ?? null;
    }
    if (!ancestorTicked) result.push(item.id);
  }
  return result;
}
